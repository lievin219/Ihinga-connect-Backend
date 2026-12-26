import { registerMessages } from "../lib/i18n.js";

registerMessages({
  en: {
    "inputs.order_confirmed.title": "{product} group order confirmed",
    "inputs.order_confirmed.body": "{product}: {quantity} {unit} at {price} RWF each, {total} RWF in total. Pay when you collect.",
    "inputs.order_ready.title": "{product} ready to collect",
    "inputs.order_ready.body": "Your {product} is ready at {seller}, {address}. Bring {total} RWF.",
    "inputs.order_cancelled.title": "{product} group order cancelled",
    "inputs.order_cancelled.body": "The group order for {product} was cancelled. {reason}",
    "seller.reviewed.title": "Seller verification: {status}",
    "seller.reviewed.body": "Your input seller profile is now {status}. {note}",
  },
  rw: {
    "inputs.order_confirmed.title": "Itumiza rusange rya {product} ryemejwe",
    "inputs.order_confirmed.body": "{product}: {quantity} {unit} kuri {price} RWF imwe, yose hamwe {total} RWF. Uzishyura uje kubifata.",
    "inputs.order_ready.title": "{product} biteguye gufatwa",
    "inputs.order_ready.body": "{product} yawe iteguye kwa {seller}, {address}. Zana {total} RWF.",
    "inputs.order_cancelled.title": "Itumiza rusange rya {product} ryahagaritswe",
    "inputs.order_cancelled.body": "Itumiza rusange rya {product} ryahagaritswe. {reason}",
    "seller.reviewed.title": "Igenzura ry'umucuruzi: {status}",
    "seller.reviewed.body": "Umwirondoro wawe w'ucuruza inyongeramusaruro ubu ni {status}. {note}",
  },
});
