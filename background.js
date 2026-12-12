// ── Storage helpers ─────────────────────────────────────────────────────────

async function getJobs() {
  const r = await chrome.storage.local.get('jobs');
  return r.jobs || [];
}

async function saveJobs(jobs) {
  await chrome.storage.local.set({ jobs });
  updateBadge(jobs);
}

function updateBadge(jobs) {
  const active = jobs.filter(j => j.status !== 'archived').length;
  const text   = active > 0 ? String(active) : '';
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
}

async function getSettings() {
  const r = await chrome.storage.local.get('settings');
  return r.settings || {
    claudeApiKey: '',
    googleClientId: '',
    followUpDays: 7,
    gmailEnabled: false,
    aiWritingEnabled: true
  };
}

async function addJob(data) {
  const jobs = await getJobs();
  const job = {
    id: Date.now().toString(),
    title: data.title || 'Unknown Position',
    company: data.company || 'Unknown Company',
    url: data.url || '',
    appliedDate: data.appliedDate || new Date().toISOString(),
    status: 'applied',
    applicationMethod: data.applicationMethod || 'online',
    contactEmail: data.contactEmail || '',
    notes: data.notes || '',
    lastUpdated: new Date().toISOString(),
    followUpSent: false,
    emailThreadIds: [],
    events: [{ date: new Date().toISOString(), type: 'applied', note: 'Applied' }]
  };
  jobs.unshift(job);
  await saveJobs(jobs);
  return job;
}

function removeJobs(jobs, ids) {
  const drop = new Set(ids);
  const kept = [], removed = [];
  jobs.forEach((job, index) => {
    if (!drop.has(job.id)) { kept.push(job); return; }
    removed.push({ job, index, after: jobs[index - 1]?.id ?? null, before: jobs.slice(index + 1).find(j => !drop.has(j.id))?.id ?? null });
  });
  return { kept, removed };
}

function restoreJobs(jobs, items) {
  const out = [...jobs];
  const have = new Set(out.map(j => j.id));
  let restored = 0;
  for (const { job, index, after, before } of [...items].sort((a, b) => a.index - b.index)) {
    if (!job?.id || have.has(job.id)) continue;
    const pos = after && have.has(after) ? out.findIndex(j => j.id === after) + 1
      : before && have.has(before) ? out.findIndex(j => j.id === before)
      : Math.min(Math.max(index ?? out.length, 0), out.length);
    out.splice(pos, 0, job);
    have.add(job.id);
    restored++;
  }
  return { jobs: out, restored };
}

async function updateJob(id, updates) {
  const jobs = await getJobs();
  const i = jobs.findIndex(j => j.id === id);
  if (i === -1) return null;
  const note = updates._note || `Status updated to ${updates.status || jobs[i].status}`;
  delete updates._note;
  if (updates.status && updates.status !== jobs[i].status) {
    jobs[i].events = jobs[i].events || [];
    jobs[i].events.push({ date: new Date().toISOString(), type: updates.status, note });
  }
  jobs[i] = { ...jobs[i], ...updates, lastUpdated: new Date().toISOString() };
  await saveJobs(jobs);
  return jobs[i];
}

// ── Gmail OAuth ──────────────────────────────────────────────────────────────

async function getGmailToken(interactive = false) {
  const settings = await getSettings();
  if (!settings.googleClientId) return null;

  const redirectUrl = chrome.identity.getRedirectURL();
  const clientId = settings.googleClientId;
  const scope = 'https://www.googleapis.com/auth/gmail.readonly';
  const authUrl =
    `https://accounts.google.com/o/oauth2/auth` +
    `?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUrl)}` +
    `&response_type=token` +
    `&scope=${encodeURIComponent(scope)}`;

  return new Promise((resolve) => {
    chrome.identity.launchWebAuthFlow(
      { url: authUrl, interactive },
      (responseUrl) => {
        if (chrome.runtime.lastError || !responseUrl) {
          resolve(null);
          return;
        }
        const match = responseUrl.match(/access_token=([^&]+)/);
        resolve(match ? match[1] : null);
      }
    );
  });
}

// ── Gmail sync ───────────────────────────────────────────────────────────────

async function syncGmail() {
  const settings = await getSettings();
  if (!settings.gmailEnabled || !settings.claudeApiKey || !settings.googleClientId) return;

  const token = await getGmailToken(false);
  if (!token) return;

  const jobs = await getJobs();
  const active = jobs.filter(j => ['applied', 'interview'].includes(j.status));

  for (const job of active) {
    await checkJobEmails(token, job, settings.claudeApiKey);
  }

  await chrome.storage.local.set({ gmailLastSync: new Date().toISOString() });
}

async function checkJobEmails(token, job, apiKey) {
  const q = `"${job.company}" newer_than:60d`;
  let res;
  try {
    res = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=10`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
  } catch { return; }

  if (!res.ok) return;
  const data = await res.json();
  if (!data.messages) return;

  const jobs = await getJobs();
  const thisJob = jobs.find(j => j.id === job.id);
  if (!thisJob) return;

  const seen = new Set(thisJob.emailThreadIds || []);
  const newMsgs = data.messages.filter(m => !seen.has(m.threadId));

  for (const msg of newMsgs) {
    const content = await getEmailContent(token, msg.id);
    if (!content) continue;

    const kind = await classifyEmail(content, apiKey, job.title, job.company);

    seen.add(msg.threadId);
    const allJobs = await getJobs();
    const j2 = allJobs.find(j => j.id === job.id);
    if (!j2) continue;
    j2.emailThreadIds = [...seen];

    if (kind === 'rejection' && j2.status !== 'rejected') {
      j2.status = 'rejected';
      j2.lastUpdated = new Date().toISOString();
      j2.events = j2.events || [];
      j2.events.push({ date: new Date().toISOString(), type: 'rejected', note: 'Rejection detected via Gmail' });
      await saveJobs(allJobs);
      notify('Application Rejected', `${job.company} sent a rejection for ${job.title}.`);
    } else if (kind === 'interview' && j2.status !== 'interview') {
      j2.status = 'interview';
      j2.lastUpdated = new Date().toISOString();
      j2.events = j2.events || [];
      j2.events.push({ date: new Date().toISOString(), type: 'interview', note: 'Interview invite detected via Gmail' });
      await saveJobs(allJobs);
      notify('Interview Invite!', `${job.company} wants to interview you for ${job.title}!`);
    } else {
      await saveJobs(allJobs);
    }
  }
}

async function getEmailContent(token, msgId) {
  let res;
  try {
    res = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msgId}?format=full`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
  } catch { return null; }

  if (!res.ok) return null;
  const msg = await res.json();
  const payload = msg.payload || {};
  const headers = payload.headers || [];

  const subject = (headers.find(h => h.name === 'Subject') || {}).value || '';
  let body = '';

  function extractBody(part) {
    if (part.mimeType === 'text/plain' && part.body?.data) {
      body = atob(part.body.data.replace(/-/g, '+').replace(/_/g, '/'));
    } else if (part.parts) {
      part.parts.forEach(extractBody);
    }
  }
  extractBody(payload);

  return `Subject: ${subject}\n\n${body.substring(0, 1500)}`;
}

async function classifyEmail(content, apiKey, title, company) {
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 10,
        messages: [{
          role: 'user',
          content: `This email is about a job application for "${title}" at "${company}". Classify it as exactly one word: rejection, interview, or other.\n\n${content}`
        }]
      })
    });
    if (!res.ok) return 'other';
    const d = await res.json();
    const t = (d.content?.[0]?.text || '').toLowerCase();
    if (t.includes('rejection')) return 'rejection';
    if (t.includes('interview')) return 'interview';
    return 'other';
  } catch { return 'other'; }
}

// ── Follow-up reminders ──────────────────────────────────────────────────────

async function checkFollowUps() {
  const settings = await getSettings();
  const jobs = await getJobs();
  const days = settings.followUpDays || 7;
  const now = Date.now();

  for (const job of jobs) {
    if (job.status !== 'applied') continue;
    if (job.followUpSent) continue;
    if (job.applicationMethod !== 'email') continue;

    const daysSince = (now - new Date(job.appliedDate).getTime()) / 86400000;
    if (daysSince < days) continue;

    const d = Math.floor(daysSince);
    chrome.notifications.create(`followup-${job.id}`, {
      type: 'basic',
      title: 'Follow-up Reminder',
      message: `You applied to ${job.title} at ${job.company} ${d} days ago via email — no response yet.`,
      buttons: [{ title: 'Open Dashboard' }]
    });
  }
}

async function checkCustomFollowups() {
  const jobs = await getJobs();
  const todayStr = new Date().toISOString().slice(0, 10);

  for (const job of jobs) {
    if (!job.followupDate) continue;
    if (job.followupDate.slice(0, 10) !== todayStr) continue;
    const notifKey = `custom-followup-notif-${job.id}-${todayStr}`;
    const r = await chrome.storage.local.get(notifKey);
    if (r[notifKey]) continue;
    await chrome.storage.local.set({ [notifKey]: true });
    chrome.notifications.create(`custom-followup-${job.id}`, {
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title: '📌 Follow-up Reminder',
      message: `Reminder to follow up on ${job.title} at ${job.company} today.`,
      buttons: [{ title: 'Open Dashboard' }]
    });
  }
}

async function checkInterviews() {
  const jobs = await getJobs();
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const tomorrowStr = new Date(now.getTime() + 86400000).toISOString().slice(0, 10);

  for (const job of jobs) {
    if (!job.interviewDate) continue;
    const dateStr = job.interviewDate.slice(0, 10);
    if (dateStr !== todayStr && dateStr !== tomorrowStr) continue;
    const notifKey = `interview-notif-${job.id}-${dateStr}`;
    const r = await chrome.storage.local.get(notifKey);
    if (r[notifKey]) continue;
    await chrome.storage.local.set({ [notifKey]: true });
    const when = dateStr === todayStr ? 'TODAY' : 'TOMORROW';
    chrome.notifications.create(`interview-${job.id}`, {
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title: `Interview ${when} 🎙`,
      message: `${job.title} at ${job.company} — interview ${when.toLowerCase()}. Good luck!`,
      buttons: [{ title: 'Open Dashboard' }]
    });
  }
}

// ── AI answer ────────────────────────────────────────────────────────────────

async function getAIAnswer(question, context, description) {
  const settings = await getSettings();
  if (!settings.claudeApiKey) return 'Please add your Claude API key in the extension settings first.';

  const jobContext = [
    context ? `Applying for: ${context}` : '',
    description ? `Job description:\n${description}` : ''
  ].filter(Boolean).join('\n\n');

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': settings.claudeApiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 400,
        messages: [{
          role: 'user',
          content: `Help me answer this job application question. Write a short, genuine answer in simple English. No corporate jargon, no buzzwords, no AI-sounding phrases. Sound like a real person talking. 2-4 sentences max.${jobContext ? `\n\n${jobContext}` : ''}\n\nQuestion: ${question}\n\nWrite the answer directly, nothing else.`
        }]
      })
    });

    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      return `API error: ${e.error?.message || res.status}`;
    }

    const d = await res.json();
    return d.content?.[0]?.text || 'Could not generate answer.';
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

async function autoArchiveClosed() {
  const settings = await getSettings();
  const days = settings.autoArchiveDays || 0;
  if (!days) return 0;
  const jobs = await getJobs();
  const now = Date.now();
  let count = 0;
  for (const j of jobs) {
    if (!['rejected', 'ghosted'].includes(j.status) || j.pinned) continue;
    const since = j.statusUpdated || j.lastUpdated || j.appliedDate;
    if ((now - new Date(since).getTime()) / 86400000 < days) continue;
    j.events = j.events || [];
    j.events.push({ date: new Date().toISOString(), type: 'archived', note: `Auto-archived after ${days} days as ${j.status}` });
    j.archivedFrom = j.status;
    j.status = 'archived';
    j.statusUpdated = new Date().toISOString();
    count++;
  }
  if (count) await saveJobs(jobs);
  return count;
}

async function checkDeadlines() {
  const jobs = await getJobs();
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const tomorrowStr = new Date(now.getTime() + 86400000).toISOString().slice(0, 10);

  for (const job of jobs) {
    if (!job.deadline || ['archived', 'rejected', 'ghosted'].includes(job.status)) continue;
    const dateStr = job.deadline.slice(0, 10);
    if (dateStr !== todayStr && dateStr !== tomorrowStr) continue;
    const notifKey = `deadline-notif-${job.id}-${dateStr}`;
    const r = await chrome.storage.local.get(notifKey);
    if (r[notifKey]) continue;
    await chrome.storage.local.set({ [notifKey]: true });
    const when = dateStr === todayStr ? 'today' : 'tomorrow';
    chrome.notifications.create(`deadline-${job.id}`, {
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title: `⏰ Deadline ${when}`,
      message: `${job.title} at ${job.company} — application closes ${when}.`,
      buttons: [{ title: 'Open Dashboard' }]
    });
  }
}

const CLOSED_POSTING_PATTERNS = [
  /no longer accepting applications/i,
  /no longer (available|open|active)/i,
  /(job|position|posting|vacancy|role) (has )?(been )?(filled|closed|expired|removed)/i,
  /(this|the) job (posting )?(has )?expired/i,
  /applications? (are |is )?(now )?closed/i,
  /job not found/i,
  /page (you('| a)re looking for )?(could not be|can'?t be|was not) found/i
];

async function checkPosting(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal, credentials: 'omit' });
    if ([404, 410].includes(res.status)) return { state: 'closed', reason: `HTTP ${res.status}` };
    if (!res.ok) return { state: 'unknown', reason: `HTTP ${res.status}` };
    const text = (await res.text()).slice(0, 500000);
    const hit = CLOSED_POSTING_PATTERNS.find(re => re.test(text));
    if (hit) return { state: 'closed', reason: text.match(hit)[0] };
    return { state: 'open', reason: '' };
  } catch (e) {
    return { state: 'unknown', reason: e.name === 'AbortError' ? 'timed out' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    title,
    message
  });
}

// ── Event listeners ──────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async () => {
  chrome.alarms.create('gmail-sync', { periodInMinutes: 15 });
  chrome.alarms.create('followup-check',  { periodInMinutes: 60 });
  chrome.alarms.create('interview-check', { periodInMinutes: 60 });
  updateBadge(await getJobs());
});

chrome.runtime.onStartup.addListener(async () => {
  updateBadge(await getJobs());
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'gmail-sync')       await syncGmail();
  if (alarm.name === 'followup-check')   { await checkFollowUps(); await checkCustomFollowups(); }
  if (alarm.name === 'interview-check')  { await checkInterviews(); await checkDeadlines(); await autoArchiveClosed(); }
});

chrome.notifications.onButtonClicked.addListener((notifId, btnIdx) => {
  if ((notifId.startsWith('followup-') || notifId.startsWith('custom-followup-') || notifId.startsWith('interview-') || notifId.startsWith('deadline-')) && btnIdx === 0) {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    switch (msg.type) {
      case 'JOB_APPLIED': {
        if (msg.job.url) {
          const existing = await getJobs();
          const norm = u => u.split('#')[0].split('?')[0].replace(/\/$/, '').toLowerCase();
          const dup = existing.find(j => j.url && norm(j.url) === norm(msg.job.url));
          if (dup) {
            reply({ ok: false, duplicate: true, appliedDate: dup.appliedDate });
            break;
          }
        }
        const job = await addJob(msg.job);
        notify('Job Tracked!', `${job.title} at ${job.company} added to your tracker.`);
        reply({ ok: true, job });
        break;
      }
      case 'GET_AI_ANSWER':
        reply({ answer: await getAIAnswer(msg.question, msg.context, msg.description) });
        break;
      case 'GET_JOBS':
        reply({ jobs: await getJobs() });
        break;
      case 'ADD_JOB': {
        const norm = u => (u || '').split('#')[0].split('?')[0].replace(/\/$/, '').toLowerCase();
        if (msg.job.url) {
          const existing = await getJobs();
          const dup = existing.find(j => j.url && norm(j.url) === norm(msg.job.url));
          if (dup) { reply({ job: dup, duplicate: true }); break; }
        }
        reply({ job: await addJob(msg.job) });
        break;
      }
      case 'UPDATE_JOB':
        reply({ job: await updateJob(msg.id, msg.updates) });
        break;
      case 'DELETE_JOB': {
        const jobs = await getJobs();
        await saveJobs(jobs.filter(j => j.id !== msg.id));
        reply({ ok: true });
        break;
      }
      case 'DELETE_JOBS': {
        const { kept, removed } = removeJobs(await getJobs(), msg.ids || []);
        if (removed.length) await saveJobs(kept);
        reply({ removed });
        break;
      }
      case 'RESTORE_JOBS': {
        const { jobs, restored } = restoreJobs(await getJobs(), msg.items || []);
        if (restored) await saveJobs(jobs);
        reply({ restored });
        break;
      }
      case 'CHECK_POSTING': {
        const result = await checkPosting(msg.url);
        const job = await updateJob(msg.id, { postingState: result.state, postingReason: result.reason, postingCheckedAt: new Date().toISOString() });
        reply({ result, job });
        break;
      }
      case 'GET_COMPANY_NOTES': {
        const r = await chrome.storage.local.get('companyNotes');
        reply({ notes: r.companyNotes || {} });
        break;
      }
      case 'GET_AVOID_LIST': {
        const r = await chrome.storage.local.get('avoidCompanies');
        reply({ avoid: r.avoidCompanies || {} });
        break;
      }
      case 'SET_AVOID': {
        const r = await chrome.storage.local.get('avoidCompanies');
        const avoid = r.avoidCompanies || {};
        if (msg.avoid && msg.key) {
          avoid[msg.key] = { name: msg.name || avoid[msg.key]?.name || msg.key, reason: (msg.reason || '').slice(0, 200), added: avoid[msg.key]?.added || new Date().toISOString() };
        } else {
          delete avoid[msg.key];
        }
        await chrome.storage.local.set({ avoidCompanies: avoid });
        reply({ avoid });
        break;
      }
      case 'GET_EMAIL_TEMPLATES': {
        const r = await chrome.storage.local.get('emailTemplates');
        reply({ templates: r.emailTemplates || {} });
        break;
      }
      case 'SAVE_EMAIL_TEMPLATE': {
        const r = await chrome.storage.local.get('emailTemplates');
        const templates = r.emailTemplates || {};
        if (msg.text) templates[msg.mode] = msg.text;
        else delete templates[msg.mode];
        await chrome.storage.local.set({ emailTemplates: templates });
        reply({ ok: true });
        break;
      }
      case 'SAVE_COMPANY_NOTE': {
        const r = await chrome.storage.local.get('companyNotes');
        const notes = r.companyNotes || {};
        if (msg.text) notes[msg.key] = { text: msg.text, updated: new Date().toISOString() };
        else delete notes[msg.key];
        await chrome.storage.local.set({ companyNotes: notes });
        reply({ ok: true });
        break;
      }
      case 'REPLACE_ALL_JOBS': {
        await saveJobs(msg.jobs);
        reply({ ok: true });
        break;
      }
      case 'GET_WISHLIST': {
        const r = await chrome.storage.local.get('wishlist');
        reply({ items: r.wishlist || [] });
        break;
      }
      case 'ADD_WISHLIST': {
        const r = await chrome.storage.local.get('wishlist');
        const list = r.wishlist || [];
        const item = { id: Date.now().toString(), ...msg.item, addedAt: new Date().toISOString() };
        list.unshift(item);
        await chrome.storage.local.set({ wishlist: list });
        reply({ item });
        break;
      }
      case 'DELETE_WISHLIST': {
        const r = await chrome.storage.local.get('wishlist');
        await chrome.storage.local.set({ wishlist: (r.wishlist || []).filter(i => i.id !== msg.id) });
        reply({ ok: true });
        break;
      }
      case 'GET_SETTINGS':
        reply({ settings: await getSettings() });
        break;
      case 'SAVE_SETTINGS':
        await chrome.storage.local.set({ settings: msg.settings });
        reply({ ok: true });
        break;
      case 'CONNECT_GMAIL':
        const token = await getGmailToken(true);
        reply({ ok: !!token, token });
        break;
      case 'SYNC_GMAIL_NOW':
        await syncGmail();
        reply({ ok: true });
        break;
      case 'GET_REDIRECT_URL':
        reply({ url: chrome.identity.getRedirectURL() });
        break;
      default:
        reply({ ok: false });
    }
  })();
  return true;
});
