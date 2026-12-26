import { registerMessages } from "../lib/i18n.js";

registerMessages({
  en: {
    "dispute.opened.title": "New dispute: {category}",
    "dispute.opened.body": "A {category} dispute was opened on the {crop} order. Review it in the admin dashboard.",
    "dispute.against.title": "A problem was reported",
    "dispute.against.body": "A {category} problem was reported on the {crop} order. Ihinga support will contact you.",
    "dispute.updated.title": "Dispute {status}",
    "dispute.updated.body": "Your dispute on the {crop} order is now {status}. {note}",
  },
  rw: {
    "dispute.opened.title": "Ikirego gishya: {category}",
    "dispute.opened.body": "Hatanzwe ikirego cya {category} ku itumiza rya {crop}. Gisuzume ku rubuga rw'ubuyobozi.",
    "dispute.against.title": "Hatanzwe ikibazo",
    "dispute.against.body": "Hatanzwe ikibazo cya {category} ku itumiza rya {crop}. Ubufasha bwa Ihinga buzakuvugisha.",
    "dispute.updated.title": "Ikirego: {status}",
    "dispute.updated.body": "Ikirego cyawe ku itumiza rya {crop} ubu ni {status}. {note}",
  },
});
