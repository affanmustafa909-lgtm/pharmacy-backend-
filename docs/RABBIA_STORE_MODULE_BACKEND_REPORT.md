# Rabbia Store Module — Backend Report

**Repo:** `pharmacy-backend-`  
**Branch:** `rabbia`  
**Date:** 2026-12-07  
**Git safety:** no commit, no push, no reset/clean

---

## Existing features reused

- `Store` model: contact, `openUntil`, `weeklyHours` / `closedDays` / `holidayHours`, `isOpen`, `acceptingOrders`, status, pharmacist string + `pharmacistUserId`, map coords, `deliveryCities`, `maxDeliveryDistanceKm`
- `getStoreOrderEligibility` (Asia/Karachi)
- `filterStoresAvailableToCustomer` + delivery city / radius logic
- `pakistanLocation.ts` (PK bbox, foreign-demo detection, listability, delivery city parse/match)
- Checkout ownership in `quoteOrder` / multi-store plan (same-store line validation)
- Admin snapshot + `POST/PATCH /admin/pharmacies`, `POST .../open`
- Catalog list/detail/products/categories already partially WIP’d for stores

---

## New / completed in this batch

### Task 1 — Store details
- Customer store payload now includes `weeklyHours`, `closedDays`, `holidayHours`
- `GET /catalog/stores/:id` gated for guests/customers via `isCustomerListableStore` (404 if foreign / non-listable)
- Detail endpoint computes delivery distance/availability from customer address query params

### Task 2 — Cart / checkout eligibility
- Existing same-store quote validation retained
- Reopen store (`POST /admin/pharmacies/:id/open`) now sets `acceptingOrders: true` when opening (previously left orders paused)
- Availability endpoint filters with full eligibility + Pakistan listability (no foreign / closed stores)

### Task 3 — Discovery
- `GET /catalog/stores` supports `q`, `sort` (`auto|distance|name|rating`), `openOnly`
- Admin PATCH/POST reject non-Pakistan map pins and non-Pakistan country values

### Pakistan-only
- Foreign demo scrubbing scripts / domain helpers retained
- No new fabricated addresses, phones, or pins added in code

---

## API / database changes

| Area | Change |
|------|--------|
| `GET /catalog/stores` | `q`, `sort`, `openOnly`; hours on payload |
| `GET /catalog/stores/:id` | Listability gate + availability extras + hours |
| `GET /catalog/products/:id/availability` | Eligibility + PK listability filter |
| `POST /admin/pharmacies` | Pakistan pin/country validation |
| `PATCH /admin/pharmacies/:id` | Pakistan pin/country validation |
| `POST /admin/pharmacies/:id/open` | Opening restores `acceptingOrders: true` |
| Prisma `Store.deliveryCities` | Already in schema WIP (live DB via prior push); formal migration file still absent |

No BFP charge activation. Auth roles unchanged.

---

## Changed files (Backend) this batch

| Path | Change |
|------|--------|
| `src/routes/catalog.ts` | Hours payload, search/sort, detail gate, availability filter |
| `src/routes/admin.ts` | PK validation; open restores acceptingOrders |

Prior WIP retained: `pakistanLocation.ts` (+tests), `availableStores.ts` (+tests), `deliveryArea.ts`, `orders.ts`, `nearbyStores.ts`, `snapshot.ts`, `seed.ts`, schema, audit scripts

---

## Test results

| Check | Result |
|-------|--------|
| `npx tsc --noEmit -p tsconfig.json` | **Passed** |
| `tsx --test pakistanLocation + availableStores + storeAvailability` | **22/22 passed** |
| Live DB store master data | Not rewritten; placeholders remain until Admin enters verified data |

---

## Missing real business data

| Store | Notes |
|-------|-------|
| ALI | Listable with PK bbox pin; pin may be generic metro — Admin must verify |
| CTY | Paused / may lack PK pin → not customer-listable |
| HCP / NEW | Often missing verified pins/addresses/phones/`deliveryCities` |
| Pharmacist names | Seed-style strings; not treated as verified business identity |
| Delivery option zones | Often empty strings |

---

## Remaining blockers

1. Formal Prisma migration commit for `deliveryCities` (column may already exist)
2. Verified Pakistan store master data entry via Admin
3. Optional: richer pharmacist profile API (currently display string + optional user id)
