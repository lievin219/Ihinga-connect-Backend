// User-facing message catalogue for notifications, SMS and USSD.
// The Kinyarwanda ("rw") strings are first drafts and must be reviewed by a
// Kinyarwanda content specialist before launch. Keep SMS texts short (160 characters).
const messages = {
  en: {
    "test.title": "Test notification",
    "test.body": "Hello {name}, this is a test notification from Ihinga.",
  },
  rw: {
    "test.title": "Ubutumwa bwo kugerageza",
    "test.body": "Muraho {name}, ubu ni ubutumwa bwo kugerageza buvuye kuri Ihinga.",
  },
};

export const SUPPORTED_LANGUAGES = Object.keys(messages);

export function registerMessages(catalogue) {
  for (const [language, entries] of Object.entries(catalogue)) {
    messages[language] = { ...(messages[language] ?? {}), ...entries };
  }
}

export function t(language, key, params = {}) {
  const template = messages[language]?.[key] ?? messages.en[key];
  if (template === undefined) {
    throw new Error(`Missing message key: ${key}`);
  }

  return template.replace(/\{(\w+)\}/g, (match, name) => (
    params[name] === undefined || params[name] === null ? match : String(params[name])
  ));
}
