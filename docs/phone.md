# Phone calls

OpenBot agents can phone workspace members, and members can phone an agent.
Calls go through **Twilio Programmable Voice** with **ConversationRelay**:

- Twilio handles the phone network, speech-to-text and text-to-speech.
- The OpenBot server receives the transcribed speech over a WebSocket and
  sends it to the agent.
- The agent's reply streams back as text, and Twilio speaks it.

The agent uses its own personality, environment and tools. The workspace
number is a Finnish +358 number and calls are in Finnish (`fi-FI`) by default.

What happens on a call:

1. An agent places a call, or an admin starts a test call. OpenBot looks up the
   person's phone number from their profile and asks Twilio to call it from the
   workspace number.
2. When the person answers, Twilio fetches instructions from OpenBot. OpenBot
   tells it to speak a short greeting and connect ConversationRelay. The greeting
   says that this is an AI assistant (EU AI Act transparency rule) and why it is
   calling.
3. Each time the person finishes speaking, the agent answers. Its reply is
   spoken as it is written, so speech starts quickly.
4. If the person talks over the agent, the agent stops. The transcript keeps
   only what the person actually heard.
5. The call ends when the agent says goodbye or the person hangs up.
   - The transcript is saved with the call.
   - When the call was started from a channel, the agent posts a short summary
     there.

Members can also call the workspace number. If the caller's number matches
exactly one member's profile, the agent chosen in the phone settings answers.
Anyone else hears a short message in Finnish and English, and the call ends.

Caller ID can be faked, so a matching number alone doesn't prove who is calling.
Only when the carrier verified the number (Twilio's STIR/SHAKEN attestation
`TN-Validation-Passed-A`) does the agent get its tools in the call. Otherwise
the agent is told the caller is unverified and can only talk: no shell, files,
web, MCP connections or calls. Each number can call at most
`maxCallsPerAgentPerHour` times an hour.

## What it costs (approximate)

These are approximate prices from December 2026, in US dollars. Always check
[Twilio's pricing page for Finland](https://www.twilio.com/en-us/voice/pricing/fi)
and the [ConversationRelay pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing)
before you rely on them.

| Item | Approximate price |
| --- | --- |
| Finnish mobile number | about $5 per month |
| Outbound call to a Finnish mobile, caller ID is your Twilio +358 number | about $0.044 per minute |
| The same call without an EEA caller ID (list rate) | about $0.45–0.52 per minute |
| Inbound call to a Finnish mobile number | about $0.011 per minute |
| ConversationRelay (speech-to-text and text-to-speech included) | about $0.07 per minute |
| Claude tokens for the conversation | billed by Anthropic; see below |

- An outbound call costs about $0.11 per minute plus Claude.
- At 100–300 call minutes a month, Twilio costs roughly $16–40 a month.
- The low $0.044 rate depends on the caller ID being an EEA number, so always
  call from the Twilio +358 number.
- Claude costs depend on the model.
  - A smaller, faster model costs a fraction of a cent per minute.
  - The default Opus model costs a few cents per minute.

## 1. Twilio account and a Finnish number

1. Create an account at [twilio.com](https://www.twilio.com) and upgrade it from
   trial: trial accounts can only call verified numbers and play a trial notice.
2. **Regulatory bundle for Finland.** Finnish numbers need one. In the Console,
   open **Phone Numbers → Regulatory Compliance → Bundles** and create a bundle
   for Finland with:
   - the business name and **Y-tunnus** (Finnish business ID), with a Trade
     Register extract (kaupparekisteriote) as proof;
   - a **Finnish street address** for the business (not a PO box);
   - the authorised representative's name, ID document and Finnish address;
   - what you'll use the number for (e.g. "internal notification calls to our
     employees by an AI assistant") and your website.

   Review usually takes from a few days to a couple of weeks.
   - Without a Finnish business and address you can't get a Twilio +358 number.
   - Twilio warns that Finnish carriers block Finnish numbers that were only
     verified as caller ID. The number must be one you bought from Twilio.
3. **Buy the number.** Open **Phone Numbers → Buy a number**, choose Finland,
   check **Voice**, and assign your approved bundle. Mobile numbers (+358 4x)
   are the usual choice.
4. Copy your **Account SID** and **Auth Token** from the Console home page.
   - OpenBot uses the Auth Token to call the API and to check that webhooks
     really come from Twilio.

## 2. A public HTTPS address

Twilio has to reach the OpenBot server over **public HTTPS** (`https://` for
webhooks, `wss://` for the voice WebSocket).
- OpenBot reports phone as not configured until `OPENBOT_PUBLIC_URL` (`publicUrl`
  in the config file) is set to an `https://` address that isn't localhost.
- `GET /api/settings/phone` and the settings page show the reason.

**Enterprise (VPS).** Put Caddy in front of the server (the VPS setup in
`deploy/` is built around it). Caddy gets a Let's Encrypt certificate
automatically and proxies WebSockets. Set the public URL to the same address,
for example:

```sh
OPENBOT_PUBLIC_URL=https://chat.example.com
```

If you run Caddy yourself, this is enough:

```
chat.example.com {
  reverse_proxy 127.0.0.1:7420
}
```

**Individual mode (desktop).** Your computer isn't reachable from the internet,
so you need a tunnel. Two options:
- Cloudflare Tunnel: `cloudflared tunnel --url http://127.0.0.1:7420`, or a
  named tunnel for a stable address.
- ngrok: `ngrok http 7420`.

Then start OpenBot with `OPENBOT_PUBLIC_URL` set to the tunnel's `https://`
address. The server also accepts requests for that host name.
- A quick tunnel's address changes every time it starts. Update the setting and
  the Twilio number's webhook each time, or use a named tunnel.

## 3. Fill in the settings

As an admin, open **Settings → Phone** (or use the API below):

- **Provider:** Twilio
- **Number:** your Twilio number in E.164 form, e.g. `+358401234567`
- **Account SID** and **Auth Token**
  - These are stored encrypted with the server secret.
  - They are never shown again or returned by the API.

Call options (`PATCH /api/settings/phone`; all optional):

| Field | Default | What it does |
| --- | --- | --- |
| `language` | `fi-FI` | Speech language. `en-US` for English. `multi` turns on automatic detection, with Deepgram or ElevenLabs only. |
| `ttsProvider` | `Google` | Text-to-speech provider: `Google`, `Amazon` or `ElevenLabs`. |
| `voice` | `fi-FI-Wavenet-A` | Voice name for the text-to-speech provider. Finnish voices differ a lot, so try a few. |
| `transcriptionProvider` | `Google` | Speech-to-text provider: `Google` or `Deepgram`. |
| `speechModel` | (provider default) | Speech-to-text model, e.g. `telephony` (Google) or `nova-3-general` (Deepgram). |
| `model` | (each agent's model) | Claude model for calls. A faster, smaller model gives snappier calls because the agent starts speaking sooner. Leave it empty to use the agent's own model (Opus by default). |
| `inboundAgentId` | none | The agent that answers when a member calls the number. With none set, every caller hears the "members only" message. |
| `maxCallMinutes` | 15 | Longest call. The agent says goodbye when it is reached. |
| `maxCallsPerAgentPerHour` | 10 | Guards against an agent calling in a loop. Also the most calls one member gets per hour from all agents together, and the most inbound calls one number may make per hour. The whole workspace places at most 60 outbound calls an hour. |

An empty string clears a field.

Each member who should receive calls adds their number (E.164) to their profile
(`PATCH /api/users/me` with `phone`). Numbers are only visible to the person
and admins.

**Inbound calls.** In the Twilio Console, open the number and set **A call comes
in** to *Webhook*, `https://<your address>/api/phone/twilio/voice`, method `POST`.
`GET /api/settings/phone` shows the exact URL under `webhooks.voice`.
- Outbound calls need nothing in the Console: OpenBot passes its URLs with each call.

## 4. Test with a manual call

1. Add your own number to your profile.
2. Pick an agent, then call yourself:

```sh
curl -X POST https://chat.example.com/api/agents/<agentId>/call \
  -H 'content-type: application/json' -H 'x-requested-with: openbot' \
  -b 'openbot_session=<your session cookie>' \
  -d '{"userId":"<your user id>","reason":"Tämä on testipuhelu","channelId":"<optional channel id>"}'
```

3. Answer the phone.
   - You'll hear the greeting.
   - Then talk with the agent, and say goodbye to end the call.
   - With a `channelId`, the agent posts a summary in that channel afterwards.

Who may start test calls:
- Admins can have any agent call any member.
- An agent's owner can have their own agent call themselves.

Calls placed by agents themselves (`ctx.phone.placeCall`) need the agent's
**phone** capability.

If something goes wrong:

- **409 `phone_not_configured`**: the message says what is missing (settings or
  the public HTTPS address).
- **502 `provider_error`**: Twilio refused the request. The message is Twilio's;
  check the SID, token and number, and that your bundle is approved.
- **The call rings but hangs up right away:** OpenBot answered the webhook
  with 403. The signature check failed. Check that the public URL is exactly
  the address Twilio uses, including `https`, the host name and no extra path.
- **Twilio's call log:** Console → Monitor → Logs → Calls shows each webhook
  request and the ConversationRelay errors.

## API

| Method & path | Who | Purpose |
| --- | --- | --- |
| `GET /api/calls?limit=` | members | Calls, newest first. Admins see all calls; members see their own. |
| `POST /api/agents/:id/call` | admins, agent owner | Test call: `{ userId, reason, context?, channelId? }` → `PhoneCall` (201). |
| `GET /api/settings/phone` | admins | `{ configured, reason, provider, number, publicUrl, webhooks, options, help }` |
| `PATCH /api/settings/phone` | admins | Change call options (above). Credentials go through `PATCH /api/settings` (`phone.accountSid`, `phone.authToken`). |
| `POST /api/phone/twilio/voice` | Twilio | TwiML for a connected outbound call or an incoming call. |
| `POST /api/phone/twilio/status` | Twilio | Call status changes (ringing, in-progress, completed, busy, no-answer, failed). |
| `POST /api/phone/twilio/action` | Twilio | The ConversationRelay session ended; answers with a hang-up. |
| `GET /api/phone/relay` (WebSocket) | Twilio | The ConversationRelay connection. |

Realtime: `call.updated { call }` goes to the person called, the agent's owner
and the admins whenever a call's status changes.

How the webhooks are protected:
- Every request to `/api/phone/twilio/*` must carry a valid `X-Twilio-Signature`.
  It is an HMAC-SHA1 over the full URL and the sorted POST parameters, keyed
  with the Auth Token.
- Outbound call URLs also carry an HMAC of the call id, so only URLs OpenBot
  generated are accepted.
- The relay WebSocket needs a one-time random token that was handed out in that
  call's TwiML.

## Privacy and rules (not legal advice)

- **Saying it's an AI:** the greeting always says it is an AI assistant (EU AI Act
  Art. 50).
- **Transcripts:** they are stored in the OpenBot database with the call record.
  Twilio recording is not turned on.
- **GDPR and employees:**
  - Tell employees about the calls in your privacy notice.
  - Sign Twilio's and Anthropic's data processing agreements.
  - In Finland, the co-operation procedure applies to companies with 20 or
    more employees before introducing this.

## Telnyx (cheaper, not implemented yet)

Telnyx offers the same model and is cheaper:
- TeXML, its TwiML-compatible markup, with `<Connect><ConversationRelay>`.
- About $1 a month for a number.
- About $0.05 per minute for Conversation Relay plus about $0.002 per minute
  for the call. The Finnish mobile termination rate isn't confirmed.
- Finnish mobile numbers only need an authorised representative. Local numbers
  need a Finnish address with proof no older than 3 months.

The code has a seam for it:
- Add a `TelnyxProvider` that implements `PhoneProvider` in
  `apps/server/src/phone/provider.ts`, and return it from `createProvider()`.
  It needs `placeCall`, `hangup` and `validateWebhook` (Telnyx signs webhooks
  with Ed25519).
- The TwiML builders and the relay protocol handling are meant to be shared.
  Check Telnyx's WebSocket message names against Twilio's first.

Choosing "telnyx" in the settings today shows "Telnyx isn't supported yet".
At small volumes the saving is a few euros a month. Start with Twilio and
switch if your call minutes grow.
