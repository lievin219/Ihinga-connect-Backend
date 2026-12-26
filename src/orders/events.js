// In-process hooks other modules use to react to group order transitions.
// Hooks run inside the transaction that made the transition, with (client, order).
const hooks = {
  ready: [],
  cancelled: [],
};

export function onOrderReady(hook) {
  hooks.ready.push(hook);
}

export function onOrderCancelled(hook) {
  hooks.cancelled.push(hook);
}

export async function emitOrderEvent(name, client, order) {
  for (const hook of hooks[name]) {
    await hook(client, order);
  }
}
