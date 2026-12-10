# BFP Charging Rules (draft for approval)

Status: **PAUSED.** BFP charges are switched off in the system (Admin > Promotions > Rules > "BFP charges"). No BFP charge is added to any order until the owner approves the rules below and an admin switches the setting on.

## What exists in the system today
- A charge rule of kind `BFP` can be configured per store (fixed amount or percentage, based on product subtotal, delivery, service charge or a subtotal before BFP).
- When the switch is off, every BFP rule is ignored when an order is quoted or placed, so customers are never charged.

## Decisions required from the business owner
| Question | Proposed default (to confirm) |
|---|---|
| When does the charge apply? | Delivery orders only; not on pickup orders |
| Who pays it? | The customer, shown as its own line in the order breakdown |
| How is it calculated? | Percentage of the product subtotal (value to be set by the owner) |
| Exceptions | Orders below a minimum value; prescription-only orders (to confirm) |
| Cancellation before pickup | Charge is not collected; order total is recalculated |
| Cancellation after pickup, or failed delivery | Charge is kept only if the cancellation is caused by the customer |
| Refund of a delivered order | BFP is refunded only when the whole order is refunded |

## Activation checklist
1. The owner approves the table above.
2. An admin creates or updates the `BFP` charge rule for each store.
3. An admin turns on "BFP charges" under Promotions > Rules.
4. Place a test order and check that the BFP line appears in the order breakdown and reports.
