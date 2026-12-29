# Ihinga Backend

Plain JavaScript backend for the Ihinga agriculture activities system, built with Express and PostgreSQL.

## Requirements

- Node.js and npm
- PostgreSQL with an `ihinga` database
- SMTP credentials for verification, invitation, and password recovery emails

## Local setup

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env` if you do not already have a local `.env`.
3. Configure `DATABASE_URL` for your PostgreSQL user and database.
4. Set `JWT_SECRET` to a unique random secret of at least 32 bytes. For example, generate one with `openssl rand -base64 48`.
5. Configure `APP_BASE_URL` as the frontend origin and set `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, and `EMAIL_FROM`.
6. Apply the database schema with `npm run db:migrate`.
7. Create the first administrator with `npm run auth:create-admin`.
8. Start the development server with `npm run dev`.

The API listens on port `3000` by default. Set `PORT` in `.env` to change it. Never commit `.env` or share its secrets.

## Authentication API

All request and response bodies are JSON.

- `POST /api/auth/register` creates a self-service account. Required fields: `fullName`, `phone`, `email`, `district`, `password`, `role` (`farmer`, `customer` (buyer), `driver`, or `input_seller`), and `acceptPrivacyPolicy: true`. Optional: `sector` and `preferredLanguage` (`rw`, the default, or `en`). `district` must be one of Rwanda's 30 districts. Phone numbers must use international format; passwords must be at least 12 characters and no more than 72 UTF-8 bytes. A verification email is sent.
- `POST /api/auth/login` accepts `phone` and `password`, returning a 15-minute bearer access token, a 30-day `refreshToken` and the user's profile. Email verification is required for password recovery, but not for login.
- `POST /api/auth/refresh` accepts `{ "refreshToken": "..." }` and returns a new access token and a new refresh token; the old refresh token stops working. Sending an old token again after 30 seconds ends every session that came from the same sign-in. Within 30 seconds (two tabs refreshing at once) it returns `409` so the client can use the newer token. A password reset or deactivation ends refresh tokens too.
- `POST /api/auth/logout` accepts `{ "refreshToken": "..." }` and ends that sign-in. It returns `204`.
- `GET /api/auth/me` returns the authenticated user's profile. Send `Authorization: Bearer <accessToken>`.
- `PATCH /api/auth/me` updates one or more of `fullName`, `district`, `sector`, and `preferredLanguage`.
- `POST /api/auth/verify-email` accepts `{ "token": "..." }` to verify an email.
- `POST /api/auth/resend-verification` accepts `{ "email": "..." }`. Its response does not reveal whether an account exists.
- `POST /api/auth/forgot-password` accepts `{ "email": "..." }`. A reset email is sent only to a verified address; the response does not reveal whether an account exists.
- `POST /api/auth/reset-password` accepts `{ "token": "...", "password": "..." }`.
- `POST /api/auth/admin/users` lets an administrator invite an `agronomist`, `government_agent`, `government`, or `admin` account. Required profile fields are `fullName`, `phone`, `email`, `district`, and `role`; the invited user sets their password from the email link. Requires an administrator bearer token.
- `POST /api/auth/accept-invitation` accepts `{ "token": "...", "password": "..." }` and signs the user in, like login.

Farmers, customers, drivers and input sellers can self-register. Agronomist, government and administrator roles cannot be self-selected during registration; an administrator must invite them. Create the first administrator locally with the CLI command above. Email verification and password-reset links point to the matching routes on `APP_BASE_URL`; the frontend should read the `token` query parameter and submit it to the API endpoint listed above.

## Crop listings API

Crop listings can be browsed without signing in. Contact details require a valid bearer access token. Only farmer accounts can create, update, and delete their own listings.

- `GET /api/crops` publicly lists available crops. Optional query parameters: `search`, `district`, `province`, `availableBy` (YYYY-MM-DD: harvest ready on or before), `minQuantity`, `maxPrice`, `qualityGrade` (`A`, `B`, `C`), `limit` (default 20, maximum 100), and `offset` (default 0).
- `GET /api/crops/:cropId` publicly returns an available listing without the farmer's phone number.
- `GET /api/crops/:cropId/contact` returns the farmer's name and district to any signed-in user. `phone` is filled in, and `phoneShared` is `true`, only for buyers who have paid for one of this farmer's orders, the farmer and admins. This keeps deals and payments in the app (risk 6).
- `GET /api/crops/mine` returns all listings belonging to the signed-in farmer, including unavailable listings.
- `POST /api/crops` creates a listing (posting an expected harvest). Required JSON fields: `cropName`, `quantityAvailable`, and `unit`. Optional fields:
  - `pricePerUnitRwf`: asking price in Rwandan francs per unit.
  - `unitWeightKg`: kilograms per unit (set automatically to 1 when the unit is `kg`). Needed for group buying and transport pricing.
  - `qualityGrade`: `A`, `B`, or `C`.
  - `availableFrom`: harvest date (YYYY-MM-DD, default today). A future date lets buyers pre-order before picking.
  - `district` (defaults to the farmer's district), `sector`, `description`, `isPerishable`.
  Buyers with an open produce request for the same crop in the same province are notified.
- `PATCH /api/crops/:cropId` updates any of the fields above plus `isAvailable`. Send `null` for `pricePerUnitRwf` to remove the asking price.
- `DELETE /api/crops/:cropId` deletes a listing owned by the signed-in farmer.

Quantities support up to three decimal places; asking prices support up to two. The unit is farmer-defined (for example `kg`, `bag`, or `crate`). Decimal values are returned as strings to preserve precision.

## Listing questions API (buyer and farmer messages)

Buyers ask the farmer about a listing inside the app. There is one conversation per listing and buyer. Numbers of nine digits or more (phone numbers, mobile money accounts) are replaced with `[…]`, and `contactHidden` marks those messages.

- `POST /api/inquiries` (buyers) accepts `{ "listingId": "...", "body": "..." }`. It starts the conversation and texts the farmer (`201`), or adds to the existing one (`200`). Returns `inquiryId` and the saved `message`.
- `GET /api/inquiries` lists the signed-in user's conversations as buyer or farmer, newest first, with `lastMessage` and `unread`.
- `GET /api/inquiries/unread-count` returns `{ "count": n }`.
- `GET /api/inquiries/:inquiryId` returns the conversation and its messages, and marks it read.
- `POST /api/inquiries/:inquiryId/messages` (the buyer or the farmer) accepts `{ "body": "..." }`. The other side gets an in-app notification.

## Market API

- `GET /api/market/prices` returns recent market prices. Optional `crop` and `district`. The response has `official` (latest price per crop, district and market recorded in the last 60 days) and `listings` (minimum, average and maximum asking price per kilogram across available listings).
- `POST /api/market/prices` records an observed market price. Government staff and administrators only. Fields: `cropName`, `district`, `pricePerKgRwf`, `observedOn`, and optional `marketName` and `source`.
- `GET /api/market/requests` lists open buyer requests (signed-in users). Optional `crop`, `district`, `limit`, `offset`. Buyer phone numbers are not shown.
- `GET /api/market/requests/mine` lists the signed-in buyer's requests.
- `POST /api/market/requests` lets a buyer (`customer`) post what they want: `cropName`, `quantityKg`, and optional `maxPricePerKgRwf`, `district` (defaults to the buyer's), `neededBy`, `notes`.
- `DELETE /api/market/requests/:requestId` closes a request.

Price alerts (any signed-in user, up to 20 active):

- `GET /api/market/alerts` lists the user's alerts.
- `POST /api/market/alerts` accepts `cropName`, `direction` (`above` or `below`), `targetPricePerKgRwf` and optional `district` (any district when left out).
- `PATCH /api/market/alerts/:alertId` accepts `{ "isActive": true|false }`. `DELETE` removes the alert.
- When a market price is recorded with an `observedOn` in the last three days, alerts that it meets are sent by SMS. For `below` alerts, a new listing whose price per kilogram is at or under the target also triggers one. Each alert texts at most once every 24 hours.

## Farm inputs API

Helps farmers find affordable seed, fertilizer and pesticides: official subsidized prices, verified sellers nearby, and group orders for bulk prices.

Catalogue and subsidized prices:

- `GET /api/inputs/products` (public) lists active products. Optional `category` (`seed`, `fertilizer`, `pesticide`, `herbicide`, `other`), `crop`, `search`, `limit`, `offset`.
- `POST /api/inputs/products` and `PATCH /api/inputs/products/:productId` (admin, government) manage products: `name`, `category`, `unit`, optional `crop`, `manufacturer`, `registrationNumber`, `description`, `isActive`.
- `GET /api/inputs/prices` (public) returns today's subsidized prices. Optional `district`, `productId`, `category`. A district price overrides the national price (`scope` says which applies).
- `POST /api/inputs/prices` (admin, government, government agents) records a price: `productId`, `season`, `priceRwf`, `validFrom`, optional `district` (omit for national), `validTo`, `source`.

Sellers and offers:

- `GET /api/inputs/sellers` (public) lists approved sellers, nearest first (`proximity`: `same_district`, `same_province`, `elsewhere`). Optional `district`, `productId` (only sellers with that product in stock).
- `GET /api/inputs/sellers/:userId` (public) returns an approved seller and their offers.
- `GET|PUT /api/inputs/sellers/me` (input seller) reads or saves the seller profile: `businessName`, `licenseNumber`, optional `district`, `sector`, `address`. Saving sends the profile back to `pending` verification.
- `GET /api/inputs/sellers/queue` (admin) lists profiles by `status` (default `pending`); `POST /api/inputs/sellers/:userId/review` with `decision` (`approved`, `rejected`, `suspended`) and optional `note`.
- `GET /api/inputs/offers` (public) lists in-stock offers from approved sellers, cheapest first. Optional `productId`, `district`.
- `GET /api/inputs/offers/mine` and `PUT /api/inputs/offers` (approved input seller) manage offers: `productId`, `priceRwf`, `stockQuantity`, optional `bulkMinQuantity` with `bulkPriceRwf`, `isActive`.

Group input orders (farmers in the same district pool an order on one offer; payment is made to the seller at collection for now):

- `GET /api/inputs/group-orders` (farmer) lists open orders in the farmer's district (or `district`).
- `GET /api/inputs/group-orders/mine` (farmer or seller) and `GET /api/inputs/group-orders/:orderId`. Pricing shows how much more quantity is needed to reach the bulk price; members see `amountDueRwf` once confirmed.
- `POST /api/inputs/group-orders` (farmer) with `offerId`, `quantity`, optional `closesAt`. `POST /:orderId/join` with `quantity`, `POST /:orderId/leave` before confirmation.
- Seller actions: `POST /:orderId/confirm` (fixes the unit price, using the bulk price if the pooled total reached it, and reserves stock), `POST /:orderId/ready` (members are told by SMS what to bring), `POST /:orderId/members/:memberId/collected` (the order is `fulfilled` once everyone has collected).
- `POST /:orderId/cancel` with optional `reason`: the seller at any point before fulfilment, or the creator while the order is open. Reserved stock returns to the offer.

## Product verification API (fake seed and chemicals)

- `GET /api/verify/sellers?query=` (public) checks a seller by licence number or business name against the official registry (`officialRegistry`, with `isCurrent`) and Ihinga's own seller profiles (`ihingaSellers`, with `onOfficialRegistry`).
- `POST /api/verify/registry` (admin, government) imports up to 500 official registry entries per call: `sellers: [{ licenseNumber, businessName, district?, validUntil? }]`, optional `source`. Existing licence numbers are updated.
- `GET /api/verify/products/:code` (public; logged with the user's district when a token is sent) checks a QR or typed product code. `result` is `genuine`, `recalled`, `expired` or `unknown`, with plain advice. Every check is recorded for aggregate reporting. Limited to 30 checks per minute per client.
- `POST /api/verify/codes` (admin, government) registers up to 1000 codes for a product batch: `productId`, `batchNumber`, `codes`, optional `expiresOn`. Codes are 6 to 40 letters, digits or dashes, stored upper-case.
- `POST /api/verify/recalls` (admin, government) recalls a batch: `productId`, `batchNumber`.
- `POST /api/verify/reports` (signed in) reports a suspected fake: `description` plus at least one of `sellerUserId`, `sellerName`, `productCode`, `productName`; optional `district` (defaults to the reporter's) and `photoUrl` (see Photo uploads). Government staff, and government agents in that district, are notified.
- `GET /api/verify/reports/mine` lists the user's reports.
- `GET /api/verify/reports` (admin, government, government agents) lists reports. Optional `status`, `district`. Government agents only see their own district.
- `PATCH /api/verify/reports/:reportId` (same roles) sets `status` (`investigating`, `confirmed`, `dismissed`) and optional `note`. The reporter is notified.
- `GET /api/verify/stats?days=30` (same roles) returns code checks by district and result, and reports by district and status.

## Farming advice API

Agronomist-reviewed advice, questions answered by text, and crop-calendar tips timed to what the farmer planted.

Articles (only published, reviewed articles are shown to farmers):

- `GET /api/advice/articles` (public) lists published articles. Optional `topic` (`planting`, `fertilizer`, `pests`, `disease`, `harvest`, `storage`, `marketing`, `other`), `crop`, `language`, `search`, `limit`, `offset`. `GET /api/advice/articles/:articleId` returns one.
- `GET /api/advice/articles/drafts`, `POST /api/advice/articles` and `PATCH /api/advice/articles/:articleId` (agronomist, admin) manage drafts: `title`, `body`, `topic`, optional `crop`, `language` (default `rw`), `keywords`. Changing a published article's content sends it back to draft for review.
- `POST /api/advice/articles/:articleId/publish` (agronomist, admin) reviews and publishes. An agronomist cannot publish their own article.

Questions:

- `POST /api/advice/questions` (farmer) with `body` and optional `cropName`. If published articles match confidently (full-text rank of at least `ADVICE_MATCH_THRESHOLD`, default 0.3), they are returned as `suggestedArticles` and the question is `suggested`; otherwise it is `escalated` to agronomists and to government agents in the farmer's district.
- `POST /api/advice/questions/:questionId/feedback` (farmer) with `resolved: true|false`. `false` escalates the question to a person.
- `GET /api/advice/questions/mine`; `GET /api/advice/questions/:questionId` returns the question, answers and suggested articles to the farmer and advisers.
- `GET /api/advice/questions/queue` (agronomist, government agent for their district, admin) lists escalated questions, oldest first.
- `POST /api/advice/questions/:questionId/answers` (agronomist, government agent) answers; the farmer receives the answer by SMS.

Plantings and timed tips:

- `GET /api/advice/plantings/mine`, `POST /api/advice/plantings` (farmer: `cropName`, `plantedOn`, optional `areaHectares`, `district`, `inputsUsed`, `notes`; returns `upcomingTips`), `PATCH /api/advice/plantings/:plantingId` (`status` `growing`/`harvested`/`failed`, `harvestedOn`, `harvestQuantityKg`, `notes`).
- `GET /api/advice/tips`, `POST /api/advice/tips` (`cropName`, `daysAfterPlanting`, `messageRw`, `messageEn`, at most 300 characters each) and `PATCH /api/advice/tips/:tipId` (`isActive`) for agronomists and admins.
- Run `npm run jobs:tips` once a day. Each tip is sent once per planting, by SMS in the farmer's language, on its day or up to three days late.

Voice questions are not supported yet; they need a telecom IVR partner.

Pest and disease alerts (from neighbours' reports):

- `POST /api/advice/pests` (farmers, agronomists, government agents) accepts `cropName`, `kind` (`pest`, `disease` or `other`), `description` and optional `district` (defaults to the user's) and `sector`. Advisers working in the district are notified, with the number of similar reports in the last 14 days. Admins are notified when the district has no advisers.
- `GET /api/advice/pests/mine` lists the user's reports.
- `GET /api/advice/pests/queue` (agronomists, government agents, admins) lists reports. Optional `status` (default `new`), `district`, `limit`, `offset`. Each report has `similarReports`.
- `POST /api/advice/pests/:reportId/review` accepts `decision` (`confirmed` or `dismissed`), `advice` (required to confirm, at most 300 characters so it fits an SMS) and optional `note`. Confirming creates a warning and confirms other open reports of the same crop in the district from the last 14 days. It texts farmers with a growing planting of that crop in the district, and everyone who reported it. Dismissing tells the reporter, with the note.
- `GET /api/advice/pests/alerts` (public) lists warnings from the last 60 days. Optional `district`, `crop`. Warnings for the farmer's district also appear in `GET /api/farmers/me/summary` as `pest_confirmed` alerts.

## Group buying API

Buyers in other locations pool their orders on a farmer's listing, choose a delivery hub, and each pay only their share of the goods and the transport. All endpoints need a bearer token.

Order status flow: `open` → `awaiting_payment` → `ready_for_pickup` → `in_transit` → `delivered`, or `cancelled` before pickup.

- `GET /api/hubs` (public) lists open delivery hubs. Optional `district`. Admins can add `includeClosed=true` to see closed hubs too, so they can reopen them. New orders cannot use a closed hub.
- `POST /api/hubs` and `PATCH /api/hubs/:hubId` (admin) manage hubs: `name`, `district`, optional `sector`, `address`, `latitude` and `longitude` (together), `isActive`.
- `GET /api/group-orders` lists open group orders buyers can join. Optional `crop`, `district` (hub district), `listingId`, `limit`, `offset`.
- `GET /api/group-orders/mine` lists orders the user buys in or sells.
- `GET /api/group-orders/:orderId` returns an order. Participants and the farmer see every buyer's quantity and share; a buyer sees `myParticipation` with `amountDueRwf` and, once they have paid and the order is ready, the `deliveryCode` to give the driver.
- `POST /api/group-orders` (customer) starts a group order: `listingId`, `quantity` (in the listing's unit), `hubId`, optional `closesAt`. The quantity is reserved from the listing immediately. The listing needs an asking price and a weight per unit. Ordering before `availableFrom` works as a pre-order.
- `POST /api/group-orders/:orderId/join` (customer) with `quantity` joins an open order.
- `POST /api/group-orders/:orderId/leave` (customer) leaves before the farmer confirms; the quantity returns to the listing.
- `POST /api/group-orders/:orderId/confirm` (the listing's farmer) accepts the order. Transport is priced from the estimated road distance between the listing's district and the hub and the total weight, then split between buyers by weight. Buyers are notified by SMS of the amount due and have `ORDER_PAYMENT_WINDOW_HOURS` (default 24) to pay.
- `POST /api/group-orders/:orderId/pay` (customer) starts a mobile money payment for the buyer's share. Optional `phone` (defaults to the account phone). Repeating the call while a payment is pending returns the same payment. When every buyer has paid, the order becomes `ready_for_pickup`.
- `POST /api/group-orders/:orderId/cancel` (the farmer or an admin) with optional `reason` cancels before pickup. Reserved quantities return to the listing and paid buyers are refunded.

Run `npm run jobs:orders` every few minutes to cancel (and refund) orders whose payment deadline passed. Transport rates come from `TRANSPORT_BASE_FEE_RWF`, `TRANSPORT_RATE_PER_KM_RWF` and `TRANSPORT_RATE_PER_TONNE_KM_RWF`; the defaults are placeholders until driver research gives real costs.

## Transport API

Registered, verified drivers carry paid group orders from the farm to the delivery hub. When every buyer has paid, the order becomes a transport job and approved drivers in the same province with enough capacity are alerted by SMS. All endpoints need a bearer token.

Job status flow: `open` → `assigned` → `picked_up` → `delivered`, or `cancelled` if the order is cancelled before pickup.

Driver profiles:

- `GET /api/transport/drivers/me` (driver) returns the driver's profile.
- `PUT /api/transport/drivers/me` (driver) creates or replaces the profile: `nationalId`, `licenseNumber`, `licenseExpiresOn`, `vehiclePlate`, `vehicleType` (`motorcycle`, `pickup`, `van`, `truck`), `capacityKg`, `insurancePolicyNumber`, `insuranceExpiresOn`, and optional `isCovered`, `isRefrigerated`, `transportPermitNumber`, `homeDistrict`. Licence and insurance must not be expired. Any change sends the profile back to `pending` verification.
- `GET /api/transport/drivers` (admin) lists profiles. Optional `status` (`pending`, `approved`, `rejected`, `suspended`).
- `POST /api/transport/drivers/:userId/review` (admin) with `decision` (`approved`, `rejected`, `suspended`) and optional `note`. The driver is notified.

Jobs (drivers must be approved with valid licence and insurance):

- `GET /api/transport/jobs` lists open jobs that fit the driver's vehicle. Optional `district` (pickup), `hubDistrict`, `date`, `limit`, `offset`. Farmer contact details are hidden until a driver is assigned.
- `GET /api/transport/jobs/suggestions` lists open jobs that can share a trip with the driver's assigned jobs: same date, same pickup or destination district, and within the vehicle's remaining capacity.
- `GET /api/transport/jobs/mine` lists the driver's jobs, active ones first.
- `GET /api/transport/jobs/:jobId` returns a job to its driver, its farmer, admins, or (while open) any driver.
- `GET /api/transport/orders/:orderId` returns the transport job of a group order to its farmer, buyers, driver and admins. The farmer sees the `pickupCode`; buyers see the driver's name, phone and plate once assigned.
- `POST /api/transport/jobs/:jobId/accept` takes an open job. Perishable loads need a covered or refrigerated vehicle. The load must fit the vehicle's capacity alongside the driver's other jobs that day.
- `POST /api/transport/jobs/:jobId/release` withdraws from an assigned job before pickup. The job reopens and other suitable drivers are texted. Withdrawing on or after the pickup day is recorded as a late withdrawal.
- Backup drivers (risk 4): run `npm run jobs:transport` every hour. A job still assigned after its pickup day is taken from the driver, recorded as a missed pickup, moved to today, and sent urgently to other suitable drivers (not the one who missed it). The farmer and buyers are told a new driver is being found. When a driver reaches three missed pickups or late withdrawals in 90 days, admins are notified to review them. The platform does not suspend drivers on its own. Counts appear in `GET /api/transport/drivers` (`noShows90Days`) and on the driver's trust record (`missedPickups`, `lateWithdrawals`).
- `POST /api/transport/jobs/:jobId/pickup` with the farmer's `code` (and optional `photoUrl`, see Photo uploads) confirms pickup; the order becomes `in_transit` and buyers are notified.
- `POST /api/transport/jobs/:jobId/deliver` with a buyer's delivery `code` (and optional `photoUrl`) confirms delivery. Escrow is released: the farmer receives the goods total minus `MARKETPLACE_COMMISSION_PERCENT` and the driver the transport cost minus `TRANSPORT_FEE_PERCENT`. Platform fees stay in escrow as revenue.

Each code allows five wrong attempts; after that the job is locked (`423`) until support helps. Document photos are referenced by URL only; file upload is not part of the API yet.

## Trust and safety API

All endpoints need a bearer token.

- `POST /api/trust/orders/:orderId/ratings` rates another member of a delivered order (farmer, buyer or driver): `rateeId`, `score` (1 to 5), optional `comment`. One rating per person per order.
- `GET /api/trust/orders/:orderId/ratings` lists an order's ratings (members and admins).
- `GET /api/trust/users/:userId` returns a user's shared trust record: average ratings by role, orders delivered or cancelled after confirming (as farmer), orders paid or left unpaid (as buyer), deliveries and on-time deliveries (as driver), disputes upheld against them, and recent reviews.
- `POST /api/trust/orders/:orderId/disputes` lets a member of a confirmed order report a problem: `category` (`quality`, `missing_quantity`, `damage`, `delay`, `loss`, `payment`, `other`), `description`, optional `againstUserId`. Allowed up to 7 days after delivery. Admins are notified.
- `GET /api/trust/disputes/mine` lists disputes the user opened or that name them.
- `GET /api/trust/disputes/:disputeId` returns a dispute to its parties and admins.
- `GET /api/trust/disputes` (admin) lists disputes. Optional `status`.
- `POST /api/trust/disputes/:disputeId/review` (admin) sets `status` (`under_review`, `resolved`, `rejected`) with optional `note`. When resolving, an optional `refund: { userId, amountRwf }` pays a buyer of the order up to what they paid. Because escrow may already be released, dispute refunds are paid from platform funds (payout purpose `dispute`).

## Cooperatives and group messages API

All endpoints need a bearer token.

- `GET /api/cooperatives` lists cooperatives (verified first). Optional `district`, `search`. `GET /api/cooperatives/mine` lists the user's cooperatives with their role and status.
- `POST /api/cooperatives` (farmer) creates a cooperative: `name`, optional `district`, `registrationNumber`, `description`. The creator becomes its manager.
- `GET /api/cooperatives/:cooperativeId`; `PATCH` (manager) updates `name`, `registrationNumber`, `description`; `POST /:cooperativeId/verify` (admin) with `isVerified`.
- `POST /:cooperativeId/join` (farmer) asks to join; `POST /:cooperativeId/leave` leaves (the last manager must name another manager first).
- `GET /:cooperativeId/members` (members; managers also see pending requests and phone numbers).
- `POST /:cooperativeId/members/:userId` (manager) with `action`: `approve`, `remove`, or `set_role` with `role` (`manager`, `member`).
- `POST /:cooperativeId/listings` (manager) creates a shared sale listing that combines members' harvests: crop listing fields (`cropName`, `unit`, `unitWeightKg` unless the unit is kg, `pricePerUnitRwf`, optional `qualityGrade`, `availableFrom`, `district`, `description`, `isPerishable`) plus `contributions: [{ farmerId, quantity }]` from active members. The listing quantity is the sum. Buyers order it like any listing; on delivery the sale proceeds are paid to the contributors in proportion to their contributed quantity.
- `GET /:cooperativeId/listings` (members) lists shared listings with contributions.
- `GET /:cooperativeId/dashboard` (manager, admin) shows members by status, listings, orders by status, sales delivered and earnings per member.

Group messages form automatically around each group order (farmer, buyers and driver), input group order (seller and members) and cooperative (active members):

- `GET /api/messages/:contextType/:contextId` lists messages, newest first. `contextType` is `group_order`, `input_group_order` or `cooperative`.
- `POST /api/messages/:contextType/:contextId` with `body` (up to 1000 characters) posts a message.

## Farmer profile API

One profile follows the farmer through the season. Farmer accounts only.

- `GET /api/farmers/me/timeline` returns everything the farmer did, oldest first: `planted`, `harvested`, `bought_input`, `asked_question`, `listed_harvest`, `delivered_sale` and `got_paid` events. Optional `season` (for example `2026A`).
- `GET /api/farmers/me/summary` returns per-season totals (plantings, hectares, harvest, input spending, sales income, questions) with `salesChangeRwf` against the previous season, `whatWorked` (best yield per hectare for each crop and the season it happened), and `alerts` (confirmed fake products in the farmer's district in the last 60 days, and recalled products the farmer checked).

Seasons follow Rwanda's calendar: A (September to February), B (March to June), C (July to August), labelled by the year they start, so `2026A` runs from September 2026 to February 2027. Confirm this labelling with the Ministry's convention before showing it to farmers.

## USSD and SMS (any phone)

Farmers with basic phones use Ihinga through USSD and SMS. Both endpoints follow Africa's Talking's form-encoded callback format and must be configured with the shared secret: `https://<api>/api/channels/ussd?key=<CHANNEL_CALLBACK_SECRET>`. The secret is required in production.

`POST /api/channels/ussd` receives `phoneNumber` and `text` (all inputs of the session joined by `*`) and replies `CON ...` or `END ...` as plain text. Menus are in Kinyarwanda by default, with English available:

- Unregistered numbers can register as farmers: language, full name, district, and privacy consent. No email or password is needed.
- Registered farmers: 1 subsidized input prices in their district, 2 sell a harvest (crop, kg, price per kg, days until ready), 3 market prices for a crop, 4 ask an agronomist (answers arrive by SMS), 5 check a product code, 6 view active orders and accept new ones (shows the pickup code once a driver is due), 7 switch language.
- Other roles are told to use the app or website.

`POST /api/channels/sms` receives incoming SMS (`from`, `text`). Commands (Kinyarwanda or English keyword):

- `BAZA <question>` / `ASK <question>`: a registered farmer asks an agronomist.
- `IGICIRO <crop>` / `PRICE <crop>`: anyone gets recent market and listing prices.
- `MENYESHA <crop> <price>` / `ALERT <crop> <price>`: a registered user sets a price alert in their district (farmers hear when the price rises to the target, buyers when it falls to it). `MENYESHA HAGARIKA` / `ALERT STOP` turns all their alerts off.
- `UDUKOKO <crop> <what you see>` / `PEST <crop> <what you see>`: a registered farmer reports a pest or disease in their district.
- `GENZURA <code>` / `CHECK <code>`: anyone checks a product code.
- Anything else gets a help message.

Voice (IVR) is not implemented yet.

## Admin dashboard API

All routes need an `admin` token, except `/stats`, which `government` users can also read.

- `GET /api/admin/stats`: anonymised aggregates for government planning. Covers active farmers per district, harvest available by crop, produce delivered in the last 90 days, counterfeit reports by district and the results of product checks.
- `GET /api/admin/overview`: active users by role, group orders by status, value delivered in the last 30 days and escrow totals (collected, paid out, held). Held money includes retained commission; platform-funded dispute refunds are reported separately. It also returns the work queues: pending drivers and sellers, open disputes and counterfeit reports, escalated questions, draft articles, failed payouts and SMS, and overdue open transport jobs.
- `GET /api/admin/users?role=&search=&active=`: find accounts by name, phone or email.
- `PATCH /api/admin/users/:id` with `{ isActive, reason? }`: deactivating an account revokes its tokens immediately. Admins cannot change their own status.
- `PATCH /api/admin/listings/:id` with `{ isAvailable, note? }`: hide or restore a harvest listing, keeping the moderation note.
- `GET /api/admin/payments?status=` and `GET /api/admin/payouts?status=`: mobile money ledger.
- `GET /api/admin/actions`: log of administrator actions.

Approving drivers, sellers, articles and disputes stays in each module's own routes, listed above. Those routes are what the overview's queue counts point to.

## Payments API (mobile money escrow)

Buyers pay through mobile money. Money is held in escrow (recorded in `payments`) and only paid out (recorded in `payouts`) to the farmer and driver after delivery is confirmed. All amounts are whole Rwandan francs.

- `GET /api/payments/mine` lists the signed-in user's payments.
- `GET /api/payments/payouts/mine` lists payouts received by the signed-in user (sale proceeds, transport fees, refunds).
- `GET /api/payments/:paymentId` returns one of the user's payments, re-checking its status with the provider if it is still pending.
- `POST /api/payments/:paymentId/simulate` with `{ "outcome": "succeeded" | "failed" }` settles a payment as if the payer answered the phone prompt. Only available with `PAYMENT_PROVIDER=mock` outside production.
- `POST /api/payments/payouts/:payoutId/retry` (admin) re-queues a payout that failed after five attempts.
- `POST|PUT /api/payments/callbacks/mtn` receives MTN MoMo callbacks. The callback body is not trusted; the payment status is always re-read from MTN.

Providers: `PAYMENT_PROVIDER=mock` (development) or `mtn_momo` (see the `MOMO_*` settings in `.env.example`). The MTN adapter follows the MTN MoMo developer API but has not been run against a live account; test it in the MTN sandbox before launch. Run `npm run jobs:payments` every minute to re-check pending collections and send pending payouts.

Fees: `MARKETPLACE_COMMISSION_PERCENT` (taken from farmer proceeds) and `TRANSPORT_FEE_PERCENT` (taken from driver fees) default to 0.

## Notifications API

Every signed-in user has an in-app notification inbox. Messages are written in the user's `preferredLanguage`; some are also sent by SMS.

- `GET /api/notifications` lists notifications, newest first. Optional `unread=true`, `limit`, `offset`. The response includes `unreadCount`.
- `POST /api/notifications/:notificationId/read` marks one notification read.
- `POST /api/notifications/read-all` marks all notifications read.

SMS are queued in the same database transaction as the change they describe and sent after it commits. Failed sends are retried up to three times; run `npm run jobs:sms` on a schedule (for example every minute) to retry them. Set `SMS_PROVIDER=log` in development to print SMS to the console, or `SMS_PROVIDER=africastalking` with `AT_USERNAME`, `AT_API_KEY` and optionally `AT_SENDER_ID` to send real messages.

Message texts live in `src/lib/i18n.js`. The Kinyarwanda texts are first drafts and need review by a Kinyarwanda content specialist.

## Photo uploads

- `POST /api/uploads` (signed in) takes the image itself as the request body, with `Content-Type` set to `image/jpeg`, `image/png` or `image/webp`. The limit is 5 MB. The file's bytes must match the type. It returns `{ "upload": { "id", "url": "/uploads/<name>" } }`. Each user can upload up to 50 photos a day.
- `GET /uploads/<name>` serves the photo. Names are random, and photos are public to anyone who has the link.
- Photo fields accept an uploaded `url` that belongs to the same user, or an https link: `photoUrl` on crop listings (`POST`/`PATCH /api/crops`), pest reports, fake product reports, and pickup and delivery confirmations.
- Files are saved in `UPLOAD_DIR` (default `uploads/`). In production, point it at a persistent volume and back it up.

## Reference data

- `GET /api/districts` lists Rwanda's 30 districts with their province. District inputs elsewhere in the API are matched case-insensitively against this list. The stored centre coordinates are approximate and are only used to estimate transport distances.

## Development settings

- `CORS_ORIGINS` is a comma-separated list of browser origins allowed to call the API. It defaults to `APP_BASE_URL`.
- `EMAIL_TRANSPORT=log` prints verification, reset and invitation links to the console instead of sending email. It is refused when `NODE_ENV=production`.

## Health endpoints

- `GET /api/health` checks that the API process is responding.
- `GET /api/health/ready` checks that the API can query PostgreSQL.

## Tests

Run all tests with `npm test`. Unit tests always run. Integration tests run only when `TEST_DATABASE_URL` points to a disposable PostgreSQL database whose name contains `test` (for example `ihinga_test`); that database's `public` schema is dropped and rebuilt on every run.

```sh
createdb ihinga_test
TEST_DATABASE_URL=postgresql://postgres:your_password@localhost:5432/ihinga_test npm test
```
