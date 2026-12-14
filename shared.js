// Helpers shared by the dashboard and the content script.

function companyKey(name) {
  return (name || '').toLowerCase()
    .replace(/\b(inc|llc|ltd|limited|gmbh|ag|bv|sa|srl|corp|corporation|co|plc)\b\.?/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

function skillMatch(jobDescription, skills) {
  if (!jobDescription || !skills || !skills.length) return null;
  const matched = [], missing = [];
  for (const skill of skills) {
    (skillSpellings(skill).some(term => mentions(jobDescription, term)) ? matched : missing).push(skill);
  }
  return { matched, missing, pct: Math.round(matched.length / skills.length * 100) };
}

function mentions(text, term) {
  const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9+#])${esc}(?![A-Za-z0-9+#])`, term.length <= 3 ? '' : 'i').test(text);
}

// A skill and the other names it goes by, e.g. Go and Golang.
function skillSpellings(skill) {
  const canon = s => (SKILL_ALIASES[s.toLowerCase()] || s).toLowerCase();
  const key = canon(skill);
  const out = [skill];
  for (const [alias, name] of Object.entries(SKILL_ALIASES)) {
    if (name.toLowerCase() !== key) continue;
    out.push(name);
    out.push(alias, alias[0].toUpperCase() + alias.slice(1), alias.toUpperCase());
  }
  return [...new Set(out)];
}

// Company name from an applicant-tracking-system link, e.g.
// boards.greenhouse.io/acme/jobs/1 → "acme".
function companyFromUrl(url) {
  try {
    const { hostname } = new URL(url);
    let m;
    // boards.greenhouse.io/COMPANY/jobs/123
    m = url.match(/greenhouse\.io\/([^\/\?]+)/);
    if (m) return m[1].replace(/-/g, ' ');
    // jobs.lever.co/COMPANY/
    m = url.match(/lever\.co\/([^\/\?]+)/);
    if (m) return m[1].replace(/-/g, ' ');
    // COMPANY.bamboohr.com
    m = hostname.match(/^([^.]+)\.bamboohr\.com/);
    if (m) return m[1].replace(/-/g, ' ');
    // COMPANY.wd1.myworkdayjobs.com or COMPANY.workday.com
    m = hostname.match(/^([^.]+)\.(wd\d+\.myworkday|workday)\.com/);
    if (m) return m[1].replace(/-/g, ' ');
    // careers.smartrecruiters.com/COMPANY/
    m = url.match(/smartrecruiters\.com\/([^\/\?]+)/);
    if (m) return m[1].replace(/-/g, ' ');
    // jobs.jobvite.com/COMPANY/
    m = url.match(/jobvite\.com\/([^\/\?]+)/);
    if (m) return m[1].replace(/-/g, ' ');
    // careers.COMPANY.com or jobs.COMPANY.com
    m = hostname.match(/^(?:careers|jobs)\.([^.]+)\./);
    if (m) return m[1].replace(/-/g, ' ');
  } catch {}
  return '';
}

// Common skills to look for in saved job descriptions, on top of settings.mySkills.
const SKILL_VOCAB = [
  'Go', 'Golang', 'Python', 'Java', 'Kotlin', 'Rust', 'C++', 'C#', 'Ruby', 'PHP', 'Scala', 'Elixir',
  'JavaScript', 'TypeScript', 'Node.js', 'React', 'Vue', 'Angular', 'Svelte',
  'SQL', 'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Elasticsearch', 'Cassandra', 'DynamoDB', 'ClickHouse',
  'Kafka', 'RabbitMQ', 'NATS', 'gRPC', 'GraphQL', 'REST', 'Protobuf', 'WebSockets',
  'Docker', 'Kubernetes', 'Helm', 'Terraform', 'Ansible', 'Linux', 'Bash',
  'AWS', 'GCP', 'Azure', 'Lambda', 'S3',
  'CI/CD', 'GitHub Actions', 'GitLab', 'Jenkins', 'ArgoCD',
  'Prometheus', 'Grafana', 'OpenTelemetry', 'Datadog',
  'Microservices', 'Distributed systems', 'Event-driven', 'TDD', 'DDD', 'Agile', 'Scrum',
  'Machine learning', 'LLM', 'Spark', 'Airflow', 'Postgres', 'K8s', 'k8s',
];
// Alternate spellings counted under one name.
const SKILL_ALIASES = { golang: 'Go', postgres: 'PostgreSQL', k8s: 'Kubernetes' };

// How a job description lines up with my skills: which of mine it asks for,
// and which common skills it asks for that are not in my list.
function jobSkillReport(jobDescription, mySkills = []) {
  if (!jobDescription || !mySkills.length) return null;
  const canon = s => (SKILL_ALIASES[s.toLowerCase()] || s).toLowerCase();
  const mine = new Set(mySkills.map(canon));
  const found = skillMatch(jobDescription, mySkills);
  const seen = new Set();
  const gaps = [];
  for (const skill of skillMatch(jobDescription, SKILL_VOCAB).matched) {
    const name = SKILL_ALIASES[skill.toLowerCase()] || skill;
    const key = canon(name);
    if (mine.has(key) || seen.has(key)) continue;
    seen.add(key);
    gaps.push(name);
  }
  const asked = found.matched.length + gaps.length;
  return { ...found, gaps, coverage: asked ? Math.round(found.matched.length / asked * 100) : null };
}
