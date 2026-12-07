# Research: phone

_Collected 2026-12-07 by research agents. Verify prices before relying on them._

## Recommendation

Use Twilio Programmable Voice with ConversationRelay. Claude does the thinking and runs on the existing Node server over a WebSocket; Twilio handles the phone side, speech-to-text and text-to-speech.

**What it costs (USD, from Twilio pages as shown in search results; the pages could not be opened directly):**
- A Twilio Finnish mobile number costs $5.00 a month.
- Outbound calls to Finnish mobiles cost $0.0440/min when the caller ID is an EEA number. That applies here because the caller ID is the Twilio +358 number. Without that, the list rate is about $0.45–0.52/min.
- ConversationRelay adds $0.07/min. It covers speech-to-text, text-to-speech, turn-taking and barge-in.
- Outbound total: about $0.114/min plus Claude tokens. Inbound: $0.0107/min plus $0.07.
- At 100–300 minutes a month that is roughly $16–40 a month plus Claude.

**Claude cost per minute (rough):**
- `claude-haiku-5-5` ($0.10 / $0.50 per million tokens): under $0.001/min.
- `claude-sonnet-5-5` ($2 / $10): about $0.01–0.02/min.
- `claude-opus-5-5` ($4 / $20): about $0.02–0.04/min, before prompt caching and thinking tokens.

**Which model to use for the voice turn:**
- `claude-haiku-5-5` at `effort: "low"` gives the lowest latency and almost no cost.
- `claude-sonnet-5-5` with `thinking: {type: "between_tools"}` is the middle option.
- On `claude-opus-5-5`, thinking cannot be turned off. Use `effort: "low"` and optionally fast mode (`speed: "fast"`, at $8 / $40). Expect the first spoken word to come later.
- Suggested pattern: Haiku 5.5 or Sonnet 5.5 holds the conversation and calls a tool that hands heavy work to Opus 5.5 in the background, then reports back.

**Cheapest alternative: Telnyx.**
- Numbers start at $1/month.
- Conversation Relay costs $0.05/min plus $0.002/min for the TeXML call, plus Finnish mobile termination. I could not find that termination rate.
- It uses the same model: a `<Connect><ConversationRelay url=wss://...>` element over a WebSocket, with no platform fee when you bring your own LLM.
- Telnyx Finnish mobile numbers only need an authorized representative. Local numbers need a Finnish address and proof of address no older than 3 months.
- At this company's volume the saving over Twilio is only a few euros a month. Write the WebSocket handler so it can work with either provider, start on Twilio because it is the better documented, and move to Telnyx later if minutes grow.

**Why not the other options:**
- **All-in-one platforms** (Vapi about $0.05/min, Retell $0.07/min plus a per-minute charge for the chosen Claude model, ElevenLabs Agents $0.08/min plus LLM at cost) still need you to bring the Twilio or SIP number. You pay their fee on top of telephony, and Claude's tools sit behind their platform.
- **OpenAI Realtime SIP** does not run Claude, so it is out.
- **Your own SIP trunk** (Zadarma: Vantaa number $3/month, Finnish mobile number $9/month; DIDWW; Finnish operators) plus Asterisk or Jambonz and your own speech-to-text and text-to-speech would only beat about $0.11/min at high volume. It costs a lot of engineering and latency tuning. Not worth it for internal notification calls.

## Options

### Twilio Programmable Voice + ConversationRelay (bring your own LLM: Claude)

**How it works:** 1. The server calls the REST API to place a call from the Twilio +358 number.
2. When the call connects, Twilio fetches TwiML containing <Connect><ConversationRelay url="wss://..." language="fi-FI" .../>.
3. Twilio opens a WebSocket to the Node server and sends transcribed caller speech as `prompt` messages.
4. The server streams Claude's reply back as `text` tokens, and Twilio speaks them with the configured text-to-speech voice.
5. Twilio handles barge-in and sends `interrupt` messages.
6. Inbound calls work the same way: point the number's voice webhook at the same TwiML.

**Costs:** - Finnish mobile number: $5.00/month (Twilio Finland voice pricing page, via search). I did not confirm the price of a local or national number.
- Outbound to Finnish mobile: $0.0440/min for EEA-origin caller ID. The list rate for other origins is $0.5172/min on the page and $0.45 in the CSV.
- Inbound on a Finnish mobile number: $0.0107/min.
- ConversationRelay: $0.07/min, publicly listed since Q3 2025.
- Total: about $0.114/min outbound and about $0.081/min inbound, plus Claude tokens.
- No extra speech-to-text or text-to-speech fees on top of ConversationRelay.

**Pros:** - Mature product with a clear, documented WebSocket protocol for bringing your own LLM.
- Barge-in, reconnects, DTMF, multiple languages and handoff are built in.
- Choice of speech-to-text (Deepgram, Google) and text-to-speech (ElevenLabs, Google, Amazon). Google STT lists fi-FI (chirp_2). ElevenLabs text-to-speech and Deepgram speech-to-text accept 'multi' for automatic language detection.
- The official `twilio` npm package covers REST calls, building TwiML and checking signatures.
- Claude stays inside your own server, so it can use your existing agents and tools.

**Cons:** - Each minute costs about $0.07 more than Telnyx.
- Finnish numbers need a regulatory bundle: a Finnish business address (no PO box), registration proof (Trade Register extract with Y-tunnus), and an authorized representative with ID and a Finnish address.
- The EEA-origin rate depends on the caller ID being an EEA number.
- I could not confirm Finnish voice and speech-to-text quality, or which providers ConversationRelay offers for fi-FI. Test it before committing.

### Telnyx TeXML/Call Control + Conversation Relay (bring your own LLM)

**How it works:** - Telnyx's equivalent of Twilio's setup: TeXML, its TwiML-compatible markup, with <Connect><ConversationRelay url=wss://... voice language>, plus a WebSocket channel to your app.
- Alternatively, raw Media Streaming over WebSocket ($0.0035/min) with your own speech-to-text and text-to-speech.
- Telnyx also sells all-in Voice AI Agents for $0.05/min, which bundle SIP, speech-to-text, LLM and text-to-speech. Using Claude there means connecting your own LLM endpoint, and LLM tokens are billed on top.

**Costs:** - Finnish local number: from $1/month (Telnyx Finland numbers page).
- Conversation Relay: $0.05/min.
- TeXML call: $0.002/min.
- Media Streaming: $0.0035/min.
- Outbound to Finnish mobile: not found. The rate sheet needs to be checked in the portal or through GET /v2/public/pricing.

**Pros:** - Cheapest rates for the provider-hosted speech approach.
- TeXML lets TwiML-style apps run largely unchanged.
- No Telnyx model fee when you bring your own LLM.
- Telnyx runs its own network.
- Finnish mobile numbers only need the name of an authorized representative.

**Cons:** - I could not confirm whether its Conversation Relay messages exactly match Twilio's field names. Telnyx documents its own WebSocket channel.
- The Finnish mobile termination rate is still unknown.
- Local and national numbers need a Finnish address plus proof of address no older than 3 months.
- Smaller ecosystem and fewer Node examples than Twilio.

### All-in-one voice agent platforms (Vapi, Retell, ElevenLabs Agents)

**How it works:** - You configure an agent on the platform: speech-to-text, LLM, text-to-speech and a phone number, usually a Twilio or Telnyx number or a SIP trunk.
- The platform runs the call loop and calls your server through webhooks or tools.
- Claude can be the LLM: Vapi and Retell list Anthropic models, and ElevenLabs supports a custom LLM with LLM usage billed at cost.

**Costs:** - Vapi: about $0.05/min platform fee plus speech-to-text, text-to-speech, LLM and telephony passed through. A third-party estimate puts the all-in cost at about $82–129 per 1,000 minutes.
- Retell: from $0.07/min plus a per-model LLM charge. One snapshot shows Claude Sonnet models at about $0.06–0.08/min. Unverified.
- ElevenLabs Agents: $0.08/min on paid plans (burst $0.16), plans $6–$990/month, LLM billed at the provider's rate, and you bring your own Twilio number or SIP trunk. A dedicated number reportedly is US-only.
- In every case, Finnish PSTN minutes and the number are billed on top.

**Pros:** - Fastest way to a working demo.
- Tuned turn-taking and latency.
- ElevenLabs text-to-speech is strong for Finnish.

**Cons:** - More expensive than ConversationRelay plus direct Claude, because you pay a platform fee on top of telephony.
- Claude runs inside someone else's loop, so your server's agent state and tools have to be exposed through webhooks or MCP.
- Prices from third-party sources conflict.
- You still need a Finnish number from Twilio, Telnyx or a SIP provider.
- Another vendor processing personal data under GDPR.

### OpenAI Realtime API with SIP

**How it works:** A SIP trunk connects directly to OpenAI's realtime speech-to-speech model.

**Costs:** Not researched further.

**Pros:** Lowest-latency speech-to-speech.

**Cons:** Does not use Claude, so it fails the requirement. Excluded.

### Own SIP trunk or Finnish DID (Zadarma, DIDWW, Sonetel, or operators like Elisa, Telia, DNA) plus a self-hosted media server and your own speech-to-text and text-to-speech

**How it works:** - Buy a +358 DID and SIP trunk.
- Run Asterisk, FreeSWITCH or Jambonz on the VPS.
- Stream audio to your own speech-to-text (for example Deepgram or Google, both with Finnish) and send Claude's output to a text-to-speech service (for example ElevenLabs, Google or Azure).
- Write turn-taking and barge-in yourself.

**Costs:** - Zadarma: Vantaa (+358 9) number $3/month, Finnish mobile number $9/month, Standard plan with no included outgoing minutes, free porting in.
- Zadarma per-minute rate to Finnish mobiles: not found.
- DIDWW: Finnish price is in a downloadable list I did not retrieve.
- Finnish operator SIP trunks: no prices found.
- Speech-to-text and text-to-speech are billed separately by their providers.

**Pros:** - Potentially the lowest marginal cost at high volume.
- Full control.
- Some providers (Sonetel, per its help page) sell Finnish numbers without local residency.

**Cons:** - A lot of engineering: media server, voice activity detection, barge-in, echo and jitter handling, latency tuning.
- More moving parts on one VPS.
- Per-minute termination rates to Finnish mobiles not confirmed.
- Not worth it for occasional internal calls.

### Plivo / Vonage / SignalWire

**How it works:** Programmable voice APIs with audio streaming over WebSocket, so you would bring your own speech-to-text and text-to-speech, or use their AI agent products.

**Costs:** - Plivo: Finnish mobile outbound $0.5980/min. This looks like the non-EEA-origin rate.
- Vonage and SignalWire: Finnish rates not checked within the search budget.

**Pros:** Alternatives if Twilio or Telnyx compliance onboarding fails.

**Cons:** - No clear price advantage was found.
- Plivo's listed Finnish mobile rate is high.
- You would rebuild speech-to-text and text-to-speech yourself unless you use their bundled AI product.

## Implementation notes

Recommended path: Twilio ConversationRelay plus Claude, inside the existing Node/TypeScript server.

Verification caveat: www.twilio.com and telnyx.com could not be opened from this session (the network allowlist blocked them). Prices and protocol details come from search-result extracts of the official pages, plus my own knowledge of the ConversationRelay docs. Check the exact attribute and field names against https://www.twilio.com/docs/voice/twiml/connect/conversationrelay and https://www.twilio.com/docs/voice/conversationrelay/websocket-messages before shipping.

**Packages**
- `twilio` (REST client, TwiML builder, `validateRequest`, `webhook()` Express middleware)
- `ws` (WebSocket server)
- `@anthropic-ai/sdk` (Claude)

**1) Buy the number**
1. In the Twilio Console, create a Regulatory Bundle for Finland with: business name, Y-tunnus (Trade Register extract), a Finnish street address (no PO box), the authorized representative's ID and Finnish address, a use case, and a website.
2. Buy the +358 number and use it as the From number. Twilio warns that Finnish carriers block 'Verified Caller ID' Finnish numbers, so the number must be one bought from Twilio.

**2) Place an outbound call**
- REST: `POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Calls.json`
- Basic auth with AccountSid and AuthToken, or an API Key SID and secret.
- Form fields: `To=+3584...`, `From=+358...`, then either `Url=https://your.host/voice/twiml?task=123` or inline `Twiml=<Response>...</Response>`.
- Optional fields: `StatusCallback`, `StatusCallbackEvent=initiated ringing answered completed`, `Timeout`, `MachineDetection=Enable` (so you don't talk to voicemail), `Record=false`.
- Node:

```ts
const client = twilio(sid, token);
await client.calls.create({ to, from, url, statusCallback, machineDetection: 'Enable' });
```

**3) TwiML returned (or passed inline)**

```xml
<Response>
  <Connect action="https://your.host/voice/relay-done">
    <ConversationRelay url="wss://your.host/voice/relay" welcomeGreeting="Hei, tässä OpenBot. Tehtäväsi valmistui." language="fi-FI" ttsProvider="ElevenLabs" voice="<voiceId>" transcriptionProvider="Deepgram" interruptible="any" dtmfDetection="true">
      <Language code="en-US" ttsProvider="ElevenLabs" voice="<voiceId>"/>
      <Parameter name="taskId" value="123"/>
    </ConversationRelay>
  </Connect>
</Response>
```

- Other attributes: `welcomeGreetingInterruptible`, `ttsLanguage`, `transcriptionLanguage`, `speechModel`, `hints`, `profanityFilter`, `preemptible`, `elevenlabsTextNormalization`, `intelligenceService`.
- `language="multi"` turns on automatic detection when Deepgram (speech-to-text) or ElevenLabs (text-to-speech) is the provider (Twilio changelog, 2025-10-07).
- Node builder:

```ts
const r = new twilio.twiml.VoiceResponse();
const c = r.connect({ action });
const cr = c.conversationRelay({ url, language: 'fi-FI', ... });
cr.language({ code: 'en-US', ... });
cr.parameter({ name: 'taskId', value: '123' });
res.type('text/xml').send(r.toString());
```

- When the session ends, `<Connect action>` receives a POST that includes `HandoffData`.
- For inbound calls, set the number's Voice webhook to the same TwiML endpoint.

**4) WebSocket protocol**

Twilio to your app:
- `{type:'setup', sessionId, callSid, accountSid, from, to, direction, callerName, callType, customParameters:{taskId}}`. Sent immediately on connect. On a reconnect it is sent again with `connectionType:'reconnect'`.
- `{type:'prompt', voicePrompt:'<transcribed caller text>', lang:'fi-FI', last:true}`. Treat `last:true` as the end of the caller's turn.
- `{type:'interrupt', utteranceUntilInterrupt:'<text spoken before barge-in>', durationUntilInterruptMs}`
- `{type:'dtmf', digit}`
- `{type:'error', description}`

Your app to Twilio:
- `{type:'text', token:'<chunk>', last:false, lang?:'fi-FI', interruptible?:true, preemptible?:false}`, streamed for each Claude text delta, then a final `{type:'text', token:'', last:true}`.
- `{type:'play', source:'https://...mp3', loop:1, interruptible, preemptible}`
- `{type:'sendDigits', digits:'1234'}`
- `{type:'language', ttsLanguage:'en-US', transcriptionLanguage:'en-US'}`, to switch Finnish/English mid-call.
- `{type:'end', handoffData:'<JSON string>'}`, to hang up or hand off (posted to `<Connect action>`).

Twilio closes the connection after 10 consecutive messages it doesn't recognise.

**5) Claude loop for each prompt**

```ts
const stream = anthropic.messages.stream({
  model: 'claude-haiku-5-5',
  max_tokens: 1024,
  output_config: { effort: 'low' },
  system: [{ type: 'text', text: VOICE_SYSTEM_FI_EN, cache_control: { type: 'ephemeral' } }],
  messages: history,
});
stream.on('text', t => ws.send(JSON.stringify({ type: 'text', token: t, last: false })));
await stream.finalMessage();
ws.send(JSON.stringify({ type: 'text', token: '', last: true }));
```

- On `interrupt`, call `stream.abort()` and cut the stored assistant turn down to `utteranceUntilInterrupt`, so Claude's history matches what the caller actually heard.
- System prompt: short spoken sentences, no markdown or lists, answer in the caller's language, numbers spelled out for text-to-speech.
- Model options:
  - `claude-opus-5-5`: thinking cannot be disabled, so keep `effort: 'low'`, optionally with `speed: 'fast'`.
  - `claude-sonnet-5-5`: `thinking: { type: 'between_tools' }` turns thinking off.
  - Use Haiku 5.5 for the live turn and hand long tasks to Opus 5.5 through a tool.

**6) Security**
- HTTP webhooks (TwiML, status callbacks): validate `X-Twilio-Signature` with `twilio.webhook({ validate: true })` or with `twilio.validateRequest(authToken, signature, fullUrl, req.body)`.
- WebSocket upgrade: Twilio sends the lowercase header `x-twilio-signature`. Validate it with `twilio.validateRequest(authToken, sig, 'wss://your.host/voice/relay' /* exact URL from TwiML, incl. query */, {})` and reject the upgrade on failure. One write-up (Classmethod) says the `wss://` scheme must be used, not `https://`.
- Also put a random per-call token in the `<Parameter>` or URL query and check it against the call you placed.
- Ignore `last` and `prompt` messages for unknown `callSid`s.

**7) Telnyx alternative (same idea)**
- TeXML: `<Connect><ConversationRelay url="wss://..." voice language>`.
- Prices: $0.002/min TeXML, $0.05/min Conversation Relay, $0.0035/min Media Streaming.
- Docs: developers.telnyx.com/docs/voice/programmable-voice/conversation-relay and /api-reference/websockets/conversationrelay-websocket-channel.
- Node package: `telnyx`.
- Keep the WebSocket adapter thin so both providers can share the Claude logic.

**EU / Finnish legal points (not legal advice)**
- **AI disclosure:** The EU AI Act Art. 50(1) transparency obligation applies from 2 Aug 2026: people must be told they are talking to an AI unless it is obvious. Put it in the welcome greeting, for example "Tämä on OpenBotin tekoälyavustaja".
- **GDPR:**
  - Lawful basis for calling employees is legitimate interest or the employment contract. Consent is weak in an employment relationship.
  - Update the employee privacy notice.
  - Sign DPAs with Twilio (or Telnyx) and Anthropic, and document US transfers (EU-US Data Privacy Framework or SCCs).
  - Minimise and set retention for transcripts and recordings. Leave Twilio recording off unless needed.
  - Consider a DPIA if calls are recorded or transcribed and stored.
- **Finland:**
  - Act on the Protection of Privacy in Working Life (759/2004): employees must be informed about technical monitoring and processing.
  - Co-operation Act (1333/2021): companies with 20 or more employees must run the co-operation procedure before introducing it.
  - The Act on Electronic Communications Services (917/2014) protects the confidentiality of communications.
  - Recording: tell participants at the start of the call and keep recordings only for a defined purpose.
- **Not marketing:** calls to the company's own staff for work notifications are not telemarketing, but put an opt-out or 'do not call after hours' setting in the app.

## Uncertainties

- The session's network allowlist blocked www.twilio.com and telnyx.com, so no page could be opened directly. Every price comes from search-result extracts of the official pages. To verify, allow those hosts in the session's network settings and re-check.
- It is not fully clear which caller-ID origins get Twilio's $0.0440/min Finnish mobile rate. Extracts say 'EEA or US/CA origin'. Place a test call and check the billed rate.
- I did not confirm the monthly price of a Twilio Finnish local or national number (as opposed to mobile), or whether Finnish mobile numbers can be bought on Twilio with voice capability without extra paperwork.
- Finnish speech in ConversationRelay is unverified: which providers and voices are offered for fi-FI, and how good speech recognition is on Finnish mobile audio. Test Google, Deepgram and ElevenLabs.
- I could not find Telnyx's per-minute rate to Finnish mobiles, or how the $0.05 Conversation Relay charge combines with call and termination charges on one call. It is also unconfirmed whether Telnyx's WebSocket messages exactly match Twilio's.
- Exact ConversationRelay TwiML attribute names, Node TwiML helper method names, and WebSocket field names are from training knowledge plus partial search snippets. Check them against the live docs.
- Not researched: rates to Finnish mobiles from Zadarma, DIDWW, Vonage and SignalWire, and SIP trunk prices from Finnish operators (Elisa, Telia, DNA).
- Retell's and Vapi's Claude prices come from conflicting third-party snapshots.
- Traficom's anti-spoofing rules may block calls from abroad that carry Finnish caller IDs. Twilio-owned Finnish numbers are expected to work, but test delivery to Elisa, Telia and DNA mobiles.
- Claude per-minute cost estimates assume about 3 turns a minute, about 2,000 input and 100 output tokens per turn, before caching. Thinking tokens on Opus 5.5 add cost and latency.
- The legal points are a general summary, not legal advice. Confirm the AI Act Art. 50 timing, employee co-operation duties and DPIA needs with counsel.

## Sources

- https://www.twilio.com/en-us/voice/pricing/fi (Finland: mobile number $5.00/mo, Finland-Mobile $0.5172/min with EEA- or US/CA-origin rate $0.0440/min, inbound mobile $0.0107/min; read via search extract 2026-12-07)
- https://www.twilio.com/content/dam/twilio-com/pricing-data/en/csv/PMded94a0dae30eaaec0f115f22859bd38_OutboundVoicePricing.csv (Finland mobile $0.45)
- https://www.twilio.com/en-us/sip-trunking/pricing/fi (Finland mobile $0.5132, EEA-origin rate $0.0400)
- https://help.twilio.com/articles/223183188-Origin-Based-Pricing-for-European-destinations
- https://twilio.com/en-us/products/conversational-ai/pricing (ConversationRelay $0.07/min)
- https://pricingsaas.com/companies/twilio/diffs/2025Q3 (ConversationRelay price first published Q3 2025)
- https://www.twilio.com/en-us/guidelines/fi/regulatory (Finnish number requirements)
- https://www.twilio.com/en-us/guidelines/fi/voice (Verified Caller ID blocking in Finland)
- https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
- https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
- https://www.twilio.com/docs/voice/conversationrelay/onboarding (X-Twilio-Signature on WebSocket handshake)
- https://www.twilio.com/docs/usage/webhooks/webhooks-security (lowercase header on WebSocket)
- https://dev.classmethod.jp/en/articles/twilio-conversationrelay-websocket-signature-verification/
- https://www.twilio.com/en-us/changelog/conversationrelay-now-supports-a-configuration-for-automatic-lan (2025-10-07, 'multi' language)
- https://twilio.com/en-us/changelog/new-features-now-available-for-conversationrelay (2025-04-01)
- https://cloud.google.com/speech-to-text/v2/docs/speech-to-text-supported-languages (fi-FI chirp_2)
- https://telnyx.com/products/conversation-relay ($0.05/min, no model fee when you bring your own LLM)
- https://telnyx.com/pricing/texml ($0.002/min)
- https://telnyx.com/pricing/voice-ai-agents ($0.05/min all-in)
- https://telnyx.com/phone-numbers/finland (from $1/month)
- https://support.telnyx.com/en/articles/5465874-finland-did-requirements
- https://www.plivo.com/sip-trunking/pricing/fi/ (Finland mobile $0.5980)
- https://zadarma.com/en/tariffs/numbers/finland (Vantaa $3/mo, mobile $9/mo)
- https://sonetel.com/en/help/help-topics/telephony/countries-supported/finland-phone-number/
- https://elevenlabs.io/pricing/agents ($0.08/min)
- https://www.stork.ai/blog/elevenlabs-agents-pricing-2026
- https://www.retellai.com/pricing
- https://dupple.com/learn/vapi-vs-retell-ai (third-party, prices read Oct 2026)
- https://www.zeeg.me/en/blog/post/vapi-ai-pricing
- Anthropic model pricing from the bundled claude-api skill (cached 2026-11-03): Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50 per million tokens
