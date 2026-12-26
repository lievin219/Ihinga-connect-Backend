// SMS delivery. SMS_PROVIDER selects the transport:
// - "log" (development default) prints messages to the console.
// - "africastalking" sends through Africa's Talking using AT_USERNAME and AT_API_KEY
//   (and optionally AT_SENDER_ID). AT_USERNAME=sandbox uses the sandbox endpoint.

function provider() {
  const name = process.env.SMS_PROVIDER ?? "log";
  if (name === "log" && process.env.NODE_ENV === "production") {
    throw new Error("SMS_PROVIDER=log is not allowed in production.");
  }

  return name;
}

async function sendWithAfricasTalking(phone, message) {
  const username = process.env.AT_USERNAME;
  const apiKey = process.env.AT_API_KEY;
  if (!username || !apiKey) {
    throw new Error("AT_USERNAME and AT_API_KEY are required for SMS_PROVIDER=africastalking.");
  }

  const host = username === "sandbox" ? "api.sandbox.africastalking.com" : "api.africastalking.com";
  const form = new URLSearchParams({ username, to: phone, message });
  if (process.env.AT_SENDER_ID) {
    form.set("from", process.env.AT_SENDER_ID);
  }

  const response = await fetch(`https://${host}/version1/messaging`, {
    method: "POST",
    headers: {
      apiKey,
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form,
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Africa's Talking responded with HTTP ${response.status}.`);
  }

  const payload = await response.json();
  const recipient = payload?.SMSMessageData?.Recipients?.[0];
  if (!recipient || ![100, 101, 102].includes(recipient.statusCode)) {
    throw new Error(`SMS rejected: ${recipient?.status ?? "no recipient in response"}.`);
  }
}

export async function sendSms(phone, message) {
  const name = provider();
  if (name === "log") {
    if (process.env.LOG_OUTBOUND !== "false") {
      console.log(`[sms:log] to=${phone} message="${message}"`);
    }
    return;
  }

  if (name === "africastalking") {
    await sendWithAfricasTalking(phone, message);
    return;
  }

  throw new Error(`Unsupported SMS_PROVIDER: ${name}`);
}
