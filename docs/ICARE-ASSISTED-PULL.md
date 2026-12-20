# i-CARE assisted approval pull – design for approval (19 Dec 2026)

Status: **design only, not built.** Nothing here presses anything in i-CARE until it is approved in writing.

## v2 (20 Dec 2026): the cycle by member type

The type is read from the member's lines in the newest GlobeMed file. The case shows it as a badge, and the offer, the order of work and the pull follow it.

| Type | How we know it | What happens after the member agrees |
|---|---|---|
| **1 – Posted, not dispensed** | Every line of this period is “Ready to be dispensed” | The case becomes **🔴 Top urgent** (first in every list). The approval is pulled at once on the chosen pharmacy. The member, the pharmacy (portal + group) and the agent are told “the approval is on pharmacy X, your order is being prepared”. The case moves to *At the pharmacy*. |
| **2 – Partly dispensed** | Some lines dispensed, some still ready (for example 8 of 10) | Only the remaining items go to the pharmacy. The member still gets the full list (all 10) with each end date, as today. Then the same pull as type 1. |
| **3 – Already dispensed this period** (about 90%) | All lines dispensed; the member dispenses on the same day each month (day 1, day 2…) | The offer is for the **next** period. After *agreed*, the pharmacy gets the order form in advance (“items 1, 2, 3, due on day 2”). At **00:00 on the due day** the approval is pulled on that pharmacy and sent to it. The member, the pharmacy and the agent are told. |

**Pull safety, for every type**
- Before any pull, the PC reads the member's Snapshot. If an approval already exists in this period (by anyone, on any pharmacy), it pulls nothing and tells the agent. This prevents a second approval.
- Only the items and quantities of the case. A missing item is 0.
- Pulled once per case and period. A retry never makes a second approval.
- The EOB PDF and the approval number go on the case. The member's message names the pharmacy.
- Kill switch, a daily cap (for example 150 pulls), and a daily report line: pulled · skipped (already approved) · failed.

**How the pull is pressed (your decision)**
- **Assisted (decided 13 Dec):** the PC fills everything and stops before ✓. An agent presses ✓ in Sarwa Chronic. For type 3, the midnight pull is prepared at 00:00 and waits for the first agent in the morning.
- **Automatic (what you asked for on 20 Dec):** the PC presses ✓ by itself. This needs your written OK, after a supervised pilot: the first 20 pulls are assisted and checked against the EOB, then automatic switches on. The kill switch and daily cap stay.

**Agents' WhatsApp** (live since 20a; numbers entered 20 Dec for Mohamed Magdy and Saad Taha): assigned, member answered, sent to and received by the pharmacy, item missing, ready, dispensed + approval, delivered, delivery failed, rated. Next to add: 🔴 Top urgent, approval pulled, and *overdue* (a case stuck past its step's time).

## What the team does by hand today (from the 19 Dec screenshots)

| Step | i-CARE screen | What is entered / pressed |
|---|---|---|
| 1 | Enter Claim (Claims Processing) | Provider (🔍 Provider Search: name / code / type → pick the pharmacy), Transaction Date and time (now), Reason Type + Reasons, Individual # (the card). OTP, Prescription Key, Claim form sequence, MCN, Fresh Desk ID stay empty. Press **Next**. |
| 2 | Pop-up | “Chronic prescription is already prepared for this month; your patient needs to dispense it now!” Press **Yes**. |
| 3 | Posted Prescription | Doctor, diagnosis, prescription date are shown; Invoice Number stays empty. Press **Submit** (once per posted prescription). |
| 4 | Medicines | One row per medicine: Signa, Prescribed Qty, Total Claimed, **Dispensed Qty** (the quantity to approve; 0 for a missing item). Press **✓** (or ✗ to cancel). |
| 5 | Explanation of Benefits (PDF) | Approval number (SSNBR), approved quantity, totals, co-insurance, net. |

No OTP is needed for this chronic flow.

## The assisted pull in Sarwa Chronic

1. **Start.** On a case at *Details confirmed* with a chosen pharmacy, the agent presses **🧾 Prepare the approval in i-CARE**. A request goes in a queue (one at a time, before the monthly reads).
2. **The Chronic PC fills steps 1–3 and stops at step 4.** It picks the pharmacy by its i-CARE provider code (a field on the pharmacy in Admin), enters the card, presses Next, Yes and Submit. It takes a **picture of every screen** (steps 1–4). It never presses ✓.
3. **The agent checks.** The case window shows the pictures step by step, plus the medicine rows with the quantities i-CARE proposes. A medicine the pharmacy does not have can be set to 0. The agent presses **✓ Approve in i-CARE**. Only the agent who pressed, on that exact screen (the rows and quantities are fingerprinted), counts.
4. **The PC presses ✓ once**, for that one claim. If the screen changed since the agent saw it, it presses nothing and asks again. It saves the EOB PDF on the case (*📎 approval*), reads the approval number, and the case moves on to the pharmacy with everything ready.
5. **Cancel / time out.** If the agent presses *Cancel*, or does not answer in 10 minutes, the PC presses ✗ and nothing is approved.

## Safety

- Off by default. Admin › i-CARE reader › **Assisted pull** switch (logged). It is a kill switch that stops at once.
- The ✓ press is always a person's press in Sarwa Chronic. It is never automatic and never done in bulk.
- Every step is in the case history: who, when, the pictures, the quantities and the approval number. The pictures stay in a private store (team only, links last 5 minutes).
- Pilot first: the first 10 pulls are on cases a Supervisor names. Then you decide.
- The daily report line counts pulls prepared, approved, cancelled, timed out and failed.
- i-CARE credentials and the session stay in the encrypted store. OTP stays a human step if i-CARE ever asks for one.

## Questions before building

1. If you stop at the medicines screen (✗ or close), does i-CARE keep anything from Next / Submit that must be deleted (Delete Transaction)?
2. Reason Type and Reasons: which values do you pick for chronic delivery? The screenshot showed “Prior Approval Reason / IN Patient – Prior Approval”.
3. When a member has two posted prescriptions (two diagnoses), should one agent press approve both together, or one at a time?

## v3 – the real screens (walked through live on 20 Dec 2026, test card, release 21b)

Seen live in i-CARE with the team, on the team's test card and the test pharmacy "sss pharmacy":

1. **Enter Claim** – Reason Type / Reasons are already *Prior Approval Reason* / *IN Patient- Prior Approval*.
2. **Provider Search** (🔍) – a window with Provider Name, **Provider Code**, Provider Type (Pharmacy). Searching by the code
   with one match picks the pharmacy by itself. A list shows ended pharmacies with "Enddate"; only the active one is used.
3. **Next** → the member area and an in-page box: "Chronic prescription is already prepared for this month; your patient
   needs to dispense it now!" (Yes / No). No box = nothing posted for this card → the pull stops.
4. **Yes** → *Posted Prescription* (doctor, diagnosis, date, Invoice Number may stay empty) → **Submit**.
5. **Medicines**: Medicine · Signa · Prescribed Qty "3 (Strip)" · Total Claimed (the amount in EGP) · **Dispensed Qty**.
   i-CARE's rules: whole numbers, 0 … prescribed, at least one above 0. **✗** only goes back – nothing is saved.
6. **✓** → "Posted Prescription" + Ok = saved; i-CARE opens the EOB from its reports server in a new window.
7. **The Snapshot** then lists the approval: pharmacy, item, qty approved, date and time, **SSNBR**, and **Print** (the EOB).
   The PC takes the SSNBR from here, and the EOB by Print when the window fails.
8. i-CARE signs out after about 30 minutes without activity. A ✓ on a signed-out page shows the sign-in page and saves
   nothing – the PC reports "NOT saved" and the Snapshot check stops any second approval.
