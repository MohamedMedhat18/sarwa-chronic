# i-CARE assisted approval pull – design for approval (19 Dec 2026)

Status: **design only, not built.** Nothing here presses anything in i-CARE until it is approved in writing.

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
