import { registerMessages } from "../lib/i18n.js";

registerMessages({
  en: {
    "order.new_participant.title": "New order for your {crop}",
    "order.new_participant.body": "{buyer} ordered {quantity} {unit} of {crop} for delivery to {hub}.",
    "order.confirmed.title": "Order confirmed: please pay",
    "order.confirmed.body": "Your share for {crop}: {amount} RWF (goods {goods} + transport {transport}). Pay by {due}.",
    "order.paid_all.title": "Order fully paid",
    "order.paid_all.body": "All buyers have paid for {crop}. A driver will be assigned for pickup.",
    "order.payment_failed.title": "Payment failed",
    "order.payment_failed.body": "Your payment of {amount} RWF for {crop} did not go through. Try again in Ihinga.",
    "order.cancelled.title": "Order cancelled",
    "order.cancelled.body": "The group order for {crop} was cancelled. Any payment you made will be refunded.",
  },
  rw: {
    "order.new_participant.title": "Hari utumije {crop}",
    "order.new_participant.body": "{buyer} yatumije {quantity} {unit} za {crop} zizagezwa kuri {hub}.",
    "order.confirmed.title": "Itumiza ryemejwe: ishyura",
    "order.confirmed.body": "Umugabane wawe kuri {crop}: {amount} RWF (ibicuruzwa {goods} + ubwikorezi {transport}). Ishyura bitarenze {due}.",
    "order.paid_all.title": "Itumiza ryishyuwe",
    "order.paid_all.body": "Abaguzi bose bishyuye {crop}. Umushoferi azagenwa wo kubitwara.",
    "order.payment_failed.title": "Kwishyura byanze",
    "order.payment_failed.body": "Kwishyura {amount} RWF kuri {crop} ntibyakunze. Ongera ugerageze kuri Ihinga.",
    "order.cancelled.title": "Itumiza ryahagaritswe",
    "order.cancelled.body": "Itumiza rusange rya {crop} ryahagaritswe. Amafaranga wishyuye azagusubizwa.",
  },
});
