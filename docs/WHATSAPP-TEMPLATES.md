# WhatsApp templates for Meta – delivery offer (ready to submit)

Prepared 29 Dec 2026 (30b). **Not submitted yet.** Buttons and templates work only on the official WhatsApp Business Platform.
The team number is still linked as an ordinary WhatsApp (WhatsApp Web on the Chronic PC), so today the member answers with 1 / 2 / 3.

When the number has moved: submit these in WhatsApp Manager › Message templates. Within 24 hours of the member's last message a
normal message with reply buttons may be sent; outside the 24 hours only an approved template.

- Category to ask for: **Utility** (Meta decides; it may classify an offer as Marketing, which has its own price and limits).
- Languages: Arabic `ar`, English `en`. `{{1}}` = first name, `{{2}}` = month. Sample values: `أحمد` / `Ahmed`, `يناير 2027` / `January 2027`.
- Quick-reply buttons: at most 25 characters each.

| Name | Language | Body | Buttons |
|---|---|---|---|
| `delivery_offer` | ar | أهلاً أ/ {{1}} 👋 علاجك الشهري لشهر {{2}} جاهز نوصّله لحد عندك، في البيت أو في الشغل، من غير ما تروح الصيدلية. تحب نوصّله؟ | أيوه وصّلوه · وصّلوه الشغل · لا شكراً |
| `delivery_offer` | en | Hi {{1}} 👋 Your {{2}} monthly medicine is ready to be delivered to you, at home or at work, no pharmacy visit needed. Would you like us to deliver it? | Yes, deliver · Deliver to work · No, thanks |
| `delivery_reminder_1` | ar | أهلاً أ/ {{1}} 👋 بنفكّرك إن علاجك لشهر {{2}} جاهز، ونقدر نوصّله لحد عندك. تحب نوصّله؟ | same three |
| `delivery_reminder_1` | en | Hi {{1}} 👋 A quick reminder: your {{2}} medicine is ready, and we can deliver it to you. Would you like us to deliver it? | same three |
| `delivery_reminder_2` | ar | أهلاً أ/ {{1}} 👋 ده آخر تذكير بخصوص توصيل علاجك لشهر {{2}}. تحب نوصّله؟ | same three |
| `delivery_reminder_2` | en | Hi {{1}} 👋 This is our last reminder about delivering your {{2}} medicine. Would you like us to deliver it? | same three |

Footer of every template: `ثروة لايف للتأمين` (ar) / `Sarwa Life Insurance` (en).

Each button means the same as today's number: 1 = home, 2 = work, 3 = no (`dlvTalkStep` in `supabase/functions/portal/index.ts`).
