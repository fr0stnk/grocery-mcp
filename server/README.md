# Grocery MCP server

This is the combined MCP server for Rami Levy and Shufersal. It starts each pinned store integration from `../upstream/` as a child MCP server over stdio. It then offers one server to the client, with a search across both stores and every store tool forwarded. Clients connect over stdio, or over Streamable HTTP when `GROCERY_HTTP` is set.

```
MCP client ──stdio──▶ grocery server ──stdio──▶ Shufersal adapter  (upstream/shufersal-cart)
                                     └─stdio──▶ Rami Levy adapter  (upstream/rami-levy-mcp)
```

The server reaches the adapters only through their public MCP tools, so updating a submodule needs no change here as long as the tool names and output shapes stay the same.

## Tools

### `search_all_stores`

This tool searches every configured store in parallel.

| Argument | Type | Default | Meaning |
|---|---|---|---|
| `query` | string | required | What to search for. Hebrew works best, for example `חלב 3%`. |
| `limit` | integer, 1–20 | 10 | Maximum results per store |
| `sortBy` | `relevance`, `unitPrice`, `price` | `relevance` | `relevance` keeps each store's own ranking, interleaved by rank. The others put the cheapest first. |
| `stores` | array of `shufersal`, `rami-levy` | all configured | Search only these stores |

It returns JSON text like this:

```json
{
  "query": "חלב 3%",
  "stores": {
    "shufersal": { "ok": true, "count": 5 },
    "rami-levy": { "ok": true, "count": 5 }
  },
  "sameProduct": [
    {
      "barcode": "7290102398065",
      "name": "חלב 3% בקרטון מהדרין",
      "offers": [
        { "store": "shufersal", "productId": "P_7290102398065", "price": 14.7 },
        { "store": "rami-levy", "productId": "329258", "price": 14.9 }
      ],
      "cheapestStore": "shufersal",
      "priceDifference": 0.2
    }
  ],
  "results": [
    {
      "store": "shufersal",
      "productId": "P_4131074",
      "barcode": null,
      "name": "חלב בקרטון 3% שומן",
      "brand": "תנובה",
      "size": "1 L",
      "price": 7.35,
      "pricePerUnit": 7.35,
      "perUnit": "L",
      "inStock": true
    }
  ]
}
```

- By default the results keep each store's relevance order, interleaved by `rank`. Sorting by unit price would put a cheap but irrelevant match first. The stores' fuzzy search pads short lists with unrelated products, so results that share no word with the query are left out and counted in `stores.<id>.unrelatedHidden`. When nothing matches, the store returns no results rather than unrelated ones: Rami Levy's search reads `בננות` (bananas) as `בנות` (girls) and answers with girls' socks. A Hebrew plural also matches by its stem (`בננות` → `בננ-`, so `בננה` counts). If nothing fits, the store is searched again in the singular (`בננה`), reported as `stores.<id>.retriedAs`. `compare_basket` uses the same filter, so an unrelated product never reaches its totals. Numbers, sizes, units and packaging words in the query (`12`, `3%`, `ליטר`, `גרם`, `מארז`, `ארוז`) do not count as a match, Rami Levy is always searched without packaging words, because its ranking rewards a literal `מארז` or `ארוז` (`בצל אדום ארוז` → `בצל אדום`, reported as `retriedAs`), and a query that finds nothing in a store is retried without them, so `ביצים 12` does not return pickles sold 10–12 per jar and `מים 1.5 ליטר` does not return a 1.5 litre kettle. Words match from their start, optionally behind a one-letter prefix (`המים`), not anywhere inside another word. A product must contain at least half of the query's naming words (words other than adjectives such as `שחור`, `טרי`, `רגיל`, colours and sizes), so `חלב ללא לקטוז` does not return regular milk and `תה שחור גולדן צילוני` does not return golden sugar. When no product does, those sharing at least one naming word are kept and the store reports `relevance: "any-word"`. A shared adjective alone is never enough: `ליפטון תה שחור` returns no black grapes or phones. A query without Hebrew letters must match every word instead, and nothing is kept when no product does: an untranslated "lactose free milk" otherwise found FREE-brand snack bars. Number and barcode queries are not filtered. When a query states a percentage (`חלב 3%`), sorting by price or unit price puts products stating another percentage last, so 1% milk does not top a 3% query. With `sortBy: "unitPrice"` each unit (`kg`, `L`, `pc`) is sorted by `pricePerUnit` as its own group, because a price per litre and a price per kilogram are not comparable. Groups come in the order they first appear by relevance, and items without a unit price come last.
- `priceBasis` says what `price` buys: `unit`, `kg`, or `package`, which is packaged produce charged by actual weight and marked `priceEstimated: true`. Shufersal's weighed items, including packages described as מחיר לפי משקל (price by weight), are `kg` when Shufersal's own per-kg comparison price equals the price, or when a per-kg offer (`ב- 69.90 ₪ לק"ג`) explains the difference. In that case `price` already includes the offer, and `regularPrice` is the price without it.
- A query without Hebrew letters that is not a barcode gets a `hint` to translate it, because both catalogs are Hebrew.
- Emoji and exclamation or question marks are dropped from a query before it is searched (`🥛 חלב!!!` → `חלב`), and punctuation glued to a word does not stop it matching.
- `size` is read from Shufersal's unit field, or else from the product name, for example `2 ליטר`, `1 ל'`, `6*200 מ"ל`, `25 שקיקים*2 גרם` or `100שקיקים 1.6גרם` (bags × weight; without a `*`, a weight over 5 g is the whole box, so `25 מעטפות 40גר'` is 40 g; bags in a box are not a multipack) or `500 גרם`. It is always shown in liters or kilograms. `null` means the size could not be read, and no value is guessed. Counts are read from `יח'`, `יחידות`, `שקיקים`, `מעטפות` and `גלילים` (`32 גלילים` → 32 pcs).
- `barcode` is the retail barcode (EAN-8, UPC-A, EAN-13 or GTIN-14). Shufersal's `P_<digits>` codes and Rami Levy's catalog both carry it. Internal codes, such as produce PLUs, give `null`.
- Many Shufersal codes have 7 digits, which are the tail of an EAN-13 starting with `729000`: `P_4131074` is `7290004131074`. Searching Shufersal for such a full barcode finds nothing, so the server retries with the 7-digit number. That barcode is inferred only when its GS1 check digit is valid, and is marked `barcodeInferred: true`. `sameProduct` groups and basket matches that rely on it report `confidence: "inferred"` instead of `"exact"`.
- `sameProduct` groups priced items with the same barcode in more than one store. Each group lists the offers cheapest first, with `cheapestStore` (or `null` on a tie) and `priceDifference`. Groups are sorted by the largest difference first. Items marked `inStock: false` remain visible in search results, sort last by price or unit price and stay out of these comparisons.
- `promotions` appears on items with offers from either store. Rami Levy's come from its catalog's `sale` records. Shufersal's come from its `promotionMsg` text. Multi-buy offers (`3 יח' ב- 15 ₪`), weight offers (`3 ק"ג ב- 49.98 ₪`) and per-kg offers (`ב- 69.90 ₪ לק"ג`) are parsed, and weight offers carry `perUnit: "kg"`. Other wording is kept as `text` only. Each one has `text`, `quantity` and `price` (for example 4 for ₪10), a per-item `unitPrice` under the offer, the `until` date, and `clubOnly` and `personal` flags.
- Packs with a count, such as eggs (`12 יחידות`, `ביצים 12 יח גדול L`), get `size: "12 pcs"`, `count: 12` and a price per piece (`perUnit: "pc"`).
- Items sold by weight carry `soldByWeight: true`. Rami Levy quotes these by kilogram. The Shufersal adapter preserves `sellingMethod` for cart quantities. For example, `BY_WEIGHT` permits a request for 1.5 kg. Without confirmation of the price basis, the quote remains an estimate and no per-kg price is inferred.
- Shufersal reports stock directly. For Rami Levy, `listedAtBranch` reports assortment. A product excluded from the branch has `inStock: false`. A listing alone leaves `inStock: null`, so prices are catalog estimates and shelf availability remains unknown.
- Shufersal is searched directly at `/online/he/search/results` (`src/shufersal-search.js`). The search uses the adapter's saved session cookies, which it reads but never writes, so the adapter remains the only process that manages the login. The adapter's own search omits promotion details. If the direct search fails, for example because the session file is missing or the site answers with a login page, the server logs why and uses the adapter's search tool instead. When a product's size cannot be read from its text, Shufersal's own comparison price, such as ₪1.58 per 100 g, fills in `pricePerUnit`.
- Rami Levy is searched through its public catalog API (`src/rami-catalog.js`), which needs no login. The adapter's search drops barcodes and promotions, and catalog search keeps working when the adapter's tokens have expired. Carts and orders still go through the adapter. The search uses `RAMI_LEVY_STORE`, `RAMI_LEVY_USER_AGENT` and `RAMI_LEVY_COOKIE` when set.
- A store that fails, returns an error or takes more than 45 seconds is reported in `stores`. The other store's results are still returned.

### `compare_basket`

This tool prices a whole shopping list in every configured store.

| Argument | Type | Meaning |
|---|---|---|
| `items` | 1–40 of `{ query, quantity?, barcode? }` | Hebrew search terms per item. The quantity defaults to 1 and is in kilograms for weighed items. `barcode` pins an exact product. |
| `stores` | array of `shufersal`, `rami-levy` | Compare only these stores |

For each item it chooses one product per store. First, the query's own constraints are read and reported in `constraints`: a pack size (`חלב 3% 1 ליטר` → 1 L), a count (`ביצים 12` → 12 units), a grade (`L`, `M`, `XL`), a percentage (`3%`) and a size or stage (`מידה 4`, `שלב 2`, as `stage`; it is not a count, and `מידה 4+` is not `מידה 4`). Products that contradict them are left out, so a request for 1 L milk never gets the 2 L carton and 12 L eggs never get 18 L or 12 M eggs. If no product in a store fits, the item is `missing` there rather than replaced. When only the count or size is what is missing, the closest product of the requested kind and grade is reported in `items[].nearest.<store>` (`productId`, `name`, `count` or `size`, `price`, `pricePerUnit`, `perUnit`, `wanted`), with a note such as "Shufersal has no 30-pack for ביצים 30; the nearest is 18 at ₪21.81 (₪1.21 each)". It is in no total, comparison or split, so the client asks the user before using it. Products whose size, count or grade cannot be read are kept after those that verifiably fit, and are marked `fit: "unverified"`. A product stating a different percentage is left out. A product stating none is judged per store: if any of that store's candidates states a percentage, the request is checkable there and the unlabelled product is left out too, so `חלב 99%` is missing rather than 3% milk. Where no candidate states one, unlabelled products are kept as `fit: "unverified"`, so `חלב 3%` does not go missing in a store that never labels fat. A count is judged the same way: where a store's eggs state 12 or 30, egg salad and egg noodles, which state no count, are left out, so `ביצים 30` gets the 30-pack or is missing.

Next, the candidates are narrowed to those that are the product asked for (`src/match.js`):

- Named ingredient forms are checked before store rank or shared barcode selection. Tortilla chips, chickpea dips and dried chickpeas, halloumi, and prepared curry sauce are excluded from searches for the corresponding tortillas, canned chickpeas, feta, and curry paste. Canned chickpeas qualify through canning or brine wording in the name, or by the exact manufacturer-confirmed GTIN `7290016087772`. A store with only unconfirmed or incompatible forms reports that ingredient as missing, outside every basket total. [Prinir product data](https://www.prinir.net/product/חומוס-גרגירים/)
- A product must name the query's first word, usually the kind of product, among the first two words of its name, or else match at least two of the query's words. `שריר עגל בננה` is a veal cut, not bananas.
- Of the rest, only those matching the most query words are kept, then those with the fewest **unrequested** words: variants and derived products the query does not mention, such as `דיאט`, `זירו`, `לימון`, `אומגה`, `קפוא`, `מלא`, `שרי`, `בחומץ`, `במלח`, `מוקפא`, `שוקולד` or `מיץ`, products made from or used with the item (`פסטלים`, `בורקס`, `פרורי`, `מרק`, `מחית`, `תמצית`, `מדליק`), appliances and tools (`נטען`, `חשמלי`, `מכשיר`, `מגב`, `מברשת`, `ספוג`, `דו צדדי`, `מגנטי`), snack editions (`יום הולדת`, `מתוקה`, `מיקס`, `ביסלי`), added flavours such as `עגבניות`, `זיתים` or `שום` (`לחם מחמצת עגבניות` for `לחם`), a container sold with the product (`סוכר לבן בצנצנת`, at a jar's price), and multipacks such as `שישייה` or `6*1.5`. A product without the form the query names, a spray (`מרסס`, `ספריי`, `תרסיס`), gel (`גל`), tablets, capsules or powder, counts as one more unrequested word. Then those naming the product first are preferred. A plural in construct state also matches its singular (`תפוחי אדמה` → `תפוח אדמה`, `חיתולים` → `חיתולי`). `מנקה` also matches `ניקוי` (`תרסיס לניקוי חלונות`). Of a store's best candidates, any priced (per unit where they all have one) more than three times their median is dropped (a ₪295 window-cleaning robot among ₪11 sprays). So `קוקה קולה זירו` gets plain Zero rather than lemon Zero, and `ביצים L 12` gets ordinary rather than Omega-3 eggs.
- When a store has only such variants, the closest is offered with `unrequested` listing the words, for example Diet Coke for `קוקה קולה 1.5 ליטר`. The item is then `notEquivalent` and the client is asked to confirm it. One that is all a store has in another form is offered with `lacks` naming the missing form, for example plain bleach for `סנו ג'אוול מרסס`, and is `notEquivalent` too.
- For sugar queries, Golden Classic, Demerara and raw sugar also count as variants unless the query names them. For `סוכר 1 ק״ג`, eligible ordinary white sugar bags rank ahead of these varieties even when both stores sell the same specialty product.
- For `דייסה לתינוקות`, the search also tries the catalog form `דייסת לתינוקות`. Only porridge with an infant label or the Materna cereal brand qualifies. Regular porridge, formula and other infant products stay out.
- Store abbreviations are expanded first (`לל"ג` → `ללא גלוטן`, `ללת"ס` → `ללא תוספת סוכר`, `נטול` → `ללא`).

Then:

1. With a pinned `barcode`, only that exact product counts.
2. Otherwise, a barcode among the **top three** results of **every** store wins, preferring the one ranked highest by the stores' own relevance. The match is `identical: true`. A shared barcode further down is usually a different kind of product: for bananas, whose top results have no barcode, it was banana milk.
3. Otherwise, each store's most relevant eligible result is used, with `identical: false`, and the client is asked to point out that the products differ.

Explicit stockouts never qualify for the basket, a cheaper-store verdict or the nearest alternative. If the matching product is unavailable, its offer can report `inStock: false` and `excluded: "OUT_OF_STOCK"`. A past order's pinned product cannot override an explicit stockout. Offers with unknown stock can contribute to estimates.

An explicit multipack request checks the number of units and the size of each one. For example, `6 יחידות 125 גרם`, `6×125 גרם` and `125 גרם × 6` all request six units of 125 g. The constraints report `count: 6`, `itemSize: "0.125 kg"` and total `size: "0.75 kg"`. One 750 g item and three 250 g items both fail this request. Confirm ambiguous pack descriptions before choosing a product. A number followed by a spaced percent sign such as `5 %` is a percentage.

A fractional quantity means kilograms. The comparison prefers matching products priced per kilogram. A unit or package price with no applicable weight conversion gives `excluded: "INCOMPATIBLE_QUANTITY_BASIS"`. Each store lists excluded lines under `notComparable`. The item is `identical` only when every offer can be priced.

For each store, the basket combines quantities of the same product with matching sale units, price, pack and promotion terms. The cheapest qualifying multi-buy applies to complete bundles. Remaining units cost the regular listed price. Two units for ₪15 plus one at ₪10 cost ₪25, even across several lines. Club and personal offers are excluded. A promotion with an `until` date applies through that day in Israel.

Each offer's `lineTotal` is its share of the full store quote, proportional to the actual quantity purchased. The largest fractional remainders receive any remaining agorot. The server recalculates promotions for the common items, each split and the delivery plan. A line's `cheapestStore` compares its cost in the common basket, which may differ from the full store quote.

The result contains:

- `items`: each item's chosen offers per store, with `cheapestStore`. An item searched by barcode (a pinned barcode, a saved preference or a past-order line) is reported with `searchedBy: "barcode"` and its saved query, the preference name or the order line's name as `query`; the barcode itself is in `barcode`. A plural query whose only match in a store is a variant (cherry tomatoes for `עגבניות`) is searched again there in the singular, so the plain product (`עגבניה`, per kg) is preferred. The same retry runs without packaging words when no product matches every word: Rami Levy answers `בצל אדום ארוז` with onion rings, but `בצל אדום` with red onions. It is `null` for an item marked `notEquivalent`, because different amounts of different products have no cheaper store.
- `totals`: each store's total, the number of items found and the `missing` queries. Each store also carries `delivery` (`fee`, `minimumOrder`, `belowMinimum`, `source`) and `totalWithDelivery`. See [Delivery fees and minimum orders](#delivery-fees-and-minimum-orders).
- `comparable`: totals over only the items every store has **like for like**, with `cheaperStore` and `difference`. This is the fair comparison. An item whose products differ in pack size (`0.5 kg vs 1 kg`), count (`18 vs 12 units`) or how they are sold (`kg vs unit`, `package vs unit`), whose prices are more than three times apart (`price 5.7× the other store's`), or five times per kg, litre or piece when both have a unit price (a premium brand can cost 3–4× the house brand per litre, and a bigger pack at the same price per kg is a size difference, `3.1 kg vs 1 kg`, not an outlier), whose weighed amounts differ by more than 2% (`0.6 kg vs 0.7 kg`, when a Shufersal pack does not come to the requested weight), or whose offer carries an `unrequested` variant or `lacks` a requested form, is marked `notEquivalent` and listed in `comparable.leftOut` with the reason. A price per kilogram, per item and per estimated package buy different amounts, so their bases must be the same. It still counts in each store's own total. Sizes that cannot be read on both sides are not treated as different.
- Shufersal packaged produce (BY_PACKAGE with a weight range, such as tomatoes at 900–1100 g) is priced per kilogram, so it compares with Rami Levy's per-kg produce. The offer carries `packWeightKg` (the midpoint), `packPrice` and `packs`: the quantity in kg divided by the pack weight, rounded half up, at least one. `lineTotal` is packs × packPrice. Pass `packs` as the quantity to `add_basket_to_cart`.
- A multipack is read as its total plus `packCount` and `itemSize`, whether written `6*1.5 ליטר` or `שישייה 1.5 ליטר`. A query for 1.5 L accepts it only when no single item fits, marked `unrequested` (`6×1.5 L`) on the offer and the item. The same six-pack in both stores is still `identical` and compared.
- `overall` combines `comparable` with unit-price estimates for products that differ only in pack size or count. Each `items[].unitPriceComparison` uses the smaller pack times the requested quantity. Three 12-packs compared with three 18-packs use 36 pieces on both sides. The store totals still price three whole packs each. The response includes `itemsCompared`, `itemsInBasket`, `cheaperStore`, `difference` and a `note`. The `likeForLike` and `estimated` fields separate those components. If estimates change the verdict, `decidedByEstimates` identifies the deciding lines. Variants, price outliers and different sale bases stay outside these estimates.
- `split` prices a selection across stores before delivery, including lines available at just one store. `savingsOnCommonItems` compares only the common lines against the cheapest single store. `notEquivalent` lines appear in `split.leftOut`. The split may cover only part of the basket. `split.withDelivery` adds one fee for each store the split uses and retains its warnings about unmet minimums. A note flags any limited search.
- `overall.withDelivery` adds the respective delivery fee to each store's comparison figure.
- `deliveryPlan` looks for a complete selection of actual products, including fees, when delivery terms are requested. See [Delivery plans](#delivery-plans).
- `notes`: club prices are excluded, a basket below a store's minimum order cannot be ordered there as it is, items with no Hebrew letters should be translated and compared again (their offers are marked `excluded: "UNTRANSLATED_QUERY"` and left out of every total, because a Latin `milk` finds a ₪2,499 `MAGENTA MILK`), weighed quantities are in kilograms, and some prices may be stale.

A store that fails is reported in `stores`, and the other store is still priced.

#### Delivery plans

A plan with `status: "available"` covers every input line from the selected stores. It uses the basket's chosen offers and assigns each line to one store. It checks the minimum on each store's subtotal after promotions and adds delivery and service charges once per store used. Equal totals favor fewer stores, then a stable selection. The plan is a catalog estimate. It does not read an existing cart, reserve stock or guarantee a checkout price.

- `items` gives each line's zero-based `index` in the basket, `store`, `productId`, sale `quantity`, `lineTotal` and any applied `promotion`. Packaged produce uses whole packs.
- `stores` lists the selected stores and `parts` gives each subtotal, fee and total. `total` includes `deliveryFees`. `bestSingle` gives the best qualifying single-store total including delivery, or `null`.
- `optimal: true` applies only to the considered offers, quantities and known fees. Up to 4,096 assignments are checked exhaustively. For larger searches, `limited: true` identifies a comparison of the single-store options and per-line selections with quantities and discounts rechecked. A cheaper plan may exist. Stores with unknown charges appear in `unknownFees` and cannot enter a plan.
- `status: "incomplete"` lists `blockedItems` when a line is unavailable or requires confirmation. This includes mismatched packs, unverified constraints, substitutions by name from past orders and unrequested variants. Stale results are excluded from the plan.
- `cart_limits` reports `cartLimits` when candidate assignments exceed static cart limits. These include 60 lines per store, 30 units or packs or 100 kg per Shufersal code, 0.5 kg steps at Shufersal and two decimal places for Rami Levy weights.
- `below_minimum` indicates that the tested eligible orders fall short. `unknown_fees` means no complete plan could be priced with the known charges. `search_limited` means the limited search found no valid plan. None of these statuses recommends an order.

#### Delivery fees and minimum orders

Delivery is one fee per order, added once to each store's total (`src/delivery.js`). Each store's `delivery.source` says where its figures come from:

- `configured`: set in the environment (`GROCERY_SHUFERSAL_DELIVERY_FEE`, `GROCERY_RAMI_LEVY_MINIMUM_ORDER` and so on; see [Configuration](#configuration)). These always win.
- `live`: Shufersal's fee is the cheapest open window in its delivery-slot list for the account's default address, read with the saved session and cached for an hour. A failed read is retried on the next basket.
- `site`: Rami Levy shows its fee only in the response to a cart write, so its figures are the site's own (₪35.90 delivery, ₪50 minimum), with the date they were `checked`.
- `unknown`: nothing gave a figure. The fee is `null`, the store's totals exclude delivery, and `overall.withDelivery` is left out.

A past Shufersal order shows a single delivery line and no service fee, so none is added. If a service fee applies to an account, set `GROCERY_SHUFERSAL_SERVICE_FEE`. Shufersal shows no minimum order. `belowMinimum: true` means the store will not take the basket as it is, so it is never `overall.withDelivery.cheaperStore`; such stores are listed in `overall.withDelivery.belowMinimum`. Each part of a split is its own order, so `split.withDelivery.belowMinimum` lists the stores whose part falls short, with a note.

#### Pricing a past order

`source: { store, order }` prices a past order in every store: "what would last week's Shufersal order cost at Rami Levy?". `order` is `"latest"` (the default) or an order code from the store's `list_orders`. It can be combined with `items`.

- Shufersal orders are read with its `get_order`, and Rami Levy's with `rami_levy_list_orders` and `rami_levy_view_order`.
- Each line is searched by barcode when it has one, including the inferred `729000` barcode of Shufersal's 7-digit codes. A store that does not stock that barcode is searched by the product's name, and its offer is marked `matchedBy: "name"`.
- The order's own store keeps the product that was bought when its code is available. A same-name replacement requires confirmation and stays out of the delivery plan.
- Each past-order line must include its product code, name and a positive quantity of at most 100 after weight conversion. An invalid line stops the comparison so a partial order cannot appear complete.
- Shufersal's weighed and packaged lines are in grams in the order history (frozen salmon `1150`), so they are compared in kilograms (`1.15`).
- The result carries `source` (store, order code, date and the total paid then) and `sourceLine` on each item. A note says that prices are today's, and that the paid total included delivery and the actual weights.

### `price_history`

How a product's price changed, per store. Give a `barcode` (every store), a `store` with a `productId`, or a saved `preference`. `days` sets the period: 90 by default, at most 365.

For each product the tool returns the daily `series`, `daysSeen`, the `lowest` and `highest` prices with their dates, and the latest observation as `current`. It marks `current` as stale when the latest day precedes today.

- `usualDays` counts observed days before the latest one. With at least one earlier day, `usualPrice` is their median. For an even count, average the two middle prices and round half an agora up. `vsUsual` subtracts that displayed median from the latest price. For example, earlier prices of ₪6 and ₪14 give a median of ₪10 and a difference of +₪1 at ₪11. A short history provides little evidence for judging a promotion.
- `isLowestSeen` compares the latest price with the recorded minimum. `change30Days` compares it with the most recent observation at least 30 days earlier, when available.

The `prices` table retains the latest live observation per catalog, product and Israeli calendar day for 400 days. Redisplaying an observation, including after midnight, leaves its original day and time unchanged. The HTTP preference tracker also searches saved preferences once a day when enabled.

Explicitly selected accounts keep separate histories across sign-ins. This applies to product IDs, barcodes and saved preferences. Existing shared history stays in the shared catalog. The daily series for one account can include different branches if that account changes branch. The cache separates current sessions and branches.

### `add_basket_to_cart`

This tool adds several products to **one** store's real cart in a single call, usually the chosen store's offers from `compare_basket`. The client then asks for confirmation once instead of once per item.

| Argument | Meaning |
|---|---|
| `store` | `shufersal` or `rami-levy` |
| `items` | 1–60 of `{ productId, quantity, name?, price? }`. `name` and `price` are only used for Rami Levy products that are not in recent search results. |
| `dry_run` | Preview only; the cart is not changed |
| `idempotency_key` | Optional opaque key, 1–128 characters, for Rami Levy additions. Reuse it for the same logical request. |

- **A dry run checks the catalog and quantity rules without changing the cart.** A real write also checks the store's response. Rejected items get a stable code.
  - `PRODUCT_NOT_FOUND` for an unknown product,
  - `OUT_OF_STOCK`, including Rami Levy items not sold at the branch,
  - `ALREADY_IN_CART` for a Shufersal product sold by weight already in the cart, whose weight is changed in Shufersal's app. Units and packs already in the cart are raised by the requested amount instead,
  - `UNSUPPORTED_PRODUCT_ID` for anything that is not a Shufersal code; variant codes such as `P_7296073409441_42` are accepted,
  - `INVALID_QUANTITY` for a fractional quantity of an item sold by unit or pack, or a Shufersal weight that is not in 0.5 kg steps. Products sold by weight take their quantity in kilograms in both stores,
  - `PRODUCT_NOT_VERIFIED` for a Rami Levy product that cannot be found again. A product outside the 15-minute search cache is re-checked live: by the barcode it had when this server last saw it (from the price history, up to two days back), otherwise by that name or the given `name`. Rami Levy's catalog cannot be searched by product id, and a caller's name and price are never trusted on their own.
- Results follow the original input order. Each line has a `status` of `would-add` (preview only), `added`, `rejected` or `unverified`. For real writes, `accepted` and `added` count confirmed input lines. Unresolved lines count toward `unverified` and keep `complete` false.
- **Shufersal** groups valid lines by product code before calling `add_to_cart`. Previews and writes reject the entire group as `INVALID_QUANTITY` if it exceeds 30 units or packs, or 100 kg. A real write checks the store's returned quantity for the product and selling method. Each original line keeps its requested quantity and can report the same final `cartQuantity`.
  - For units and packs already in the cart, the server uses `set_quantity` once per code. Starting with 5 and adding 2 and 3 gives one target of 10. A target above 30 is rejected before that call. Previews cannot check the starting quantity.
  - An interrupted, ambiguous or mismatched result gives `unverified` with `CART_UNVERIFIED` and `safeToRetry: false`. The server stops further quantity updates. Check the cart in Shufersal before making another change. Never automatically resend an unverified addition.
  - Concurrent `add_basket_to_cart` writes sharing the same Shufersal adapter instance in one process receive `CART_SYNC_IN_PROGRESS` while a change is running. The competing write is not sent. This guard does not cover separate processes, direct store tools or changes made in the retailer's app.
- **Rami Levy:** the server supplies product names and prices. `listedAtBranch` reports catalog assortment. A listed offer still has `inStock: null` when shelf stock is unknown; it can be used for estimated prices. Differences from the request price are reported as `priceChanged`. An old catalog result returned as stale on lookup cannot authorize a write. Weighed quantities use kilograms with at most two decimal places. The adapter sends the whole cart in a single sync. A line listed in the sync response can carry `writeReportedAccepted: true` while its checkout state remains unverified.
- Nothing is ordered or paid. Checkout happens in the store's app or site.

### Rami Levy cart retries and journal

The combined MCP server uses the same cart journal for HTTP and stdio. Rami Levy's `add_basket_to_cart`, `rami_levy_add_item`, `rami_levy_add_items` and `rami_levy_reorder_from_history` accept the optional `idempotency_key`. Use a client-generated key for the first attempt and repeat it with the same operation and arguments to recover the result. Object property order and explicit default values are equivalent. Product order, quantities, names and caller prices are part of the request. A replay returns the saved result before searching or contacting the adapter. Historical journal entries that contain only an acknowledgment are returned as unverified, preserving the key and original journal row.

- `verified` with `complete:true` requires a complete independent read of the same cart context and agreement on quantities. `partial` identifies an observed but incomplete or inconsistent outcome. `unverified` applies when the independent read is missing or unusable. The currently pinned retail adapter has no independent cart read. Its ordinary Rami Levy writes return `unverified`, including clears and removals. `rami_levy_view_cart` reads only the adapter's persistent local cart. Reload the retailer checkout to inspect the storefront.
- For a real basket, `added` and `accepted` count confirmed additions. `unverified` counts lines with an unresolved quantity. `safeToRetry` identifies a quantity explicitly not applied and safe to submit with a new key. An unavailable line with a retained quantity is unsafe to retry. A known discrepancy between the local cart and the full remote baseline returns `CART_BASELINE_MISMATCH` before sending the full-replace POST. A read identified as belonging to a different account, branch or fulfillment context cannot verify quantities.
- `totals.estimatedItemsSubtotal` uses catalog prices for the priced requested lines. `totals.writeReportedCartSubtotal` is the product subtotal quoted by the write response for the whole cart. Independent cart subtotal, delivery fee and checkout total use `verifiedCartSubtotal`, `verifiedDeliveryFee` and `verifiedCheckoutTotal`. They stay `null` when unavailable. The legacy `serverTotal` field now aliases `verifiedCartSubtotal` on combined write results. The local adapter's read-only cart estimate has its existing semantics.

- `IDEMPOTENCY_KEY_CONFLICT` means the account already used the key for different arguments or a different tool.
- `CART_SYNC_IN_PROGRESS` means the account has a cart change running. Retry the same request with the same key after it finishes.
- `CART_SYNC_UNKNOWN` means the store may have applied the change. A lost response, an interrupted executor or a failure to save the result after sending can leave this state. An authorized replay with the same key and arguments never resends the change. The original caller can retrieve the saved response. Other authorized shoppers receive only the unknown-outcome error for that key.
- `CART_RECONCILIATION_REQUIRED` means an earlier unknown outcome has paused new changes to this account. The new request was never sent. This also covers unkeyed changes, removals and clears. Reads, previews and other accounts remain available. An acknowledged write with `verification: "unverified"` due only to a missing independent read does not pause the account.
- `CART_SYNC_UNAVAILABLE` means the journal was unavailable before the write. The server requires a durable reservation before contacting the adapter for a mutation. The server returns `INVALID_ARGUMENT` for a key supplied on a Shufersal request.

Calls without a key are recorded and serialized with other writes, including `rami_levy_remove_item` and `rami_levy_clear_cart`. A dry run reserves no key. A completed journal write can carry an unverified storefront outcome. The journal records the account, caller ID, operation, timestamps and the safe fields needed for replay. A local rollback leaves the retailer outcome unknown.

The guarantee covers combined processes on the same host sharing both the grocery database volume and the Rami Levy cart volume. Keep `grocery.db` and its adjacent `.cart-locks` directory on local storage. Linux uses the kernel advisory lock via `flock` (included in the Docker base image), and other platforms use a separate SQLite gate file. Direct calls to a standalone retailer adapter or edits on the retailer's website are outside this guarantee. The default Rami adapter runs its cart handlers in the combined process, so the account lock remains held after an MCP request times out until the handler finishes.

#### Reconciling an unknown Rami Levy write

The retailer receives a full cart replacement. A new addition from a stale local copy could erase a change that the retailer already applied. Only a local operator with access to the existing journal and adapter files can resume writes. The command has no MCP endpoint and sends nothing to the store.

1. Ask everyone using this account to pause other changes. Confirm the active store account, branch and fulfillment method with its owner. From the repository root, use the same files and paths as the combined server. Get the pending operation ID with the read-only command below. A null ID means there is no pending operation. If a request is still running, wait for it to finish and check again.

   ```sh
   node server/src/reconcile-rami-cart.js --status --journal "$JOURNAL" --account "$STORE_ACCOUNT_ID"
   ```

2. Reload the retailer checkout and independently inspect **every** product ID and quantity. Compare them with the local `rami_levy_view_cart` result. A local view alone cannot establish the retailer's state. If the retailer has applied a change missing locally, preserve the differences and consult the owner. Only with their explicit agreement, manually align the cart in the retailer interface with the local copy. Reload and recheck the complete retailer cart. Leave writes paused if the owner wants to keep a difference or the context cannot be confirmed.
3. Supply the fresh retailer snapshot on standard input from a protected file. The following synthetic example shows the required JSON shape. Use one entry per product, numeric quantities with up to two decimal places and `[]` only for a confirmed empty cart.

   ```json
   {"storeAccountId":"example-account","operationId":"example-operation","branch":"412","complete":true,"items":[{"productId":"101","quantity":1.25}]}
   ```

   ```sh
   node server/src/reconcile-rami-cart.js --journal "$JOURNAL" --cart "$CART_DB" < "$RETAILER_SNAPSHOT"
   ```

4. Expect `{"resolved":true}` and recheck status. The command holds the account lock, checks the owner, operation, branch and mirror, and compares the entire cart. An exact match records the resolution while retaining the original journal and replay result. No write is retried. A mismatch keeps the account paused. There is no force option.

Schema 10 gives the adapter's local copy a persistent identity at send time. For older operations, use the original account's configured adapter path and branch (`RAMI_LEVY_DB_PATH` and `RAMI_LEVY_STORE` where set), or its original isolated account directory. Schema 9 did not record the original mirror identity. Verify that context independently before recovery. Migration preserves unresolved history unless a later complete verified write established a new baseline.

### `server_info` and version reporting

`server_info` reports what is running:

- `version`, plus `fullVersion`, which adds the short commit (`0.1.0+2f08eed`),
- the full git `commit`,
- `buildDate`,
- `imageTag`,
- the pinned `upstream` adapter commits,
- `startedAt` and `uptimeSeconds`,
- `readOnly`,
- each store's connection.

The same `fullVersion` is the `serverInfo.version` every MCP client receives when it connects, in semantic-versioning build-metadata form. `GET /health` returns `{ ok, version, commit, buildDate }`.

Images get the commit, build time and upstream commits as build arguments from the image workflow. Compose passes `GROCERY_IMAGE_TAG` into the container. Local runs read the commits from git, and the values are `null` when neither source is available.

### `account_status` and login warnings

For the [paired store-account router](#selected-account-status), the API reports status by selected account. The standalone combined server checks each store's login live using Shufersal's `status` and Rami Levy's `check_status`. It reports a `state` per store: `ok`, `rejected` when the store refused the login, or `unknown` when the check timed out or the adapter could not be reached. `loggedIn` is `true`, `false` or `null` to match. It also reports when the Rami Levy token expires (`expiresAt`, `daysLeft`). Only a `rejected` login returns `howToRenew`. With the account page enabled, it says to reconnect the store there. An `unknown` check adds a warning to that response only.

The server also keeps track of login health between calls:

- The Rami Levy `ecomtoken` is a JWT, so its expiry date is read from the token itself, with no network call.
- Any call that fails with a login-type error, such as `auth_expired` or "not signed in", is remembered until the store works again.

While something needs attention, every `search_all_stores` and `compare_basket` result carries `accountWarnings`. The instructions ask the client to tell the user in one sentence. Warnings start 7 days before the Rami Levy token expires. Search keeps working without a Rami Levy login, because it uses the public catalog, so the warning says that only carts and orders are affected.

MCP cannot message a user outside a conversation. For a daily check, a client's own scheduler can call `account_status`, for example a ChatGPT scheduled task.

### Versioned cart changes

Enable `GROCERY_CART_CHANGES_V1=1` only with [store account selection](#store-account-selection) enabled. The default is off. All four calls require `version: 1` and an explicitly selected `store_account_id`. The server checks your current access on every call, including status and replay. Each store has its own plan, preview and retry key. There is no transaction across stores.

1. Use `plan_basket` for one store. Supply one to ten distinct product codes with whole quantities from 1 to 30. You may add a catalog `query` to a line to locate that exact code. The server uses `compare_basket`. Another product cannot silently replace a requested code. Plans expire five minutes after creation. The amount covers these catalog items in agorot and excludes delivery and checkout charges.

   ```json
   {"version":1,"store_account_id":"example-account","store":"shufersal","items":[{"productId":"P_7290004131074","quantity":2}]}
   ```

2. Call `preview_cart_change` with the same version and account plus the returned `plan_id`. It checks the entire plan. For an eligible Shufersal account, the server runs the existing basket dry run, checks current prices by exact code and reads the full cart. Each eligible line reports `before`, `quantity`, `target` and `unitPriceAgorot`. For example, two units at ₪6.50 each add 1,300 agorot. If `canApply` is false, follow the returned reason and next action. Read-only accounts can plan. Rami Levy requires manual continuation because the adapter cannot independently read the retailer cart.
3. Show the exact account, product codes, quantities and `subtotalAgorot` to the user. Only after explicit approval, call `apply_cart_change` with the same version and account, the specific `preview_id`, `confirm: true` and a unique `idempotency_key`. Adjustments require a new plan. The first reserved attempt consumes the entire plan, including its other previews. A retry must use the original preview and key. A key is scoped to the caller and account.
4. Call `get_cart_change` with the version, account and `preview_id` to check progress without resending. Completed outcomes remain readable after expiry. When an independent read is reliable, `lines` includes the zero-based request index and the before, target and observed quantities. Other cart contents stay private.

| State | Meaning |
|---|---|
| `not_sent` | No write was sent. Check the reason or wait if another operation is busy. |
| `pending` | Execution is in progress. Check the same preview again. |
| `rejected` | The retailer declined the lines and the cart was unchanged. |
| `unknown` | Execution was interrupted or the write reply was lost. Inspect the retailer cart manually before starting a new plan. |
| `unverified` | The available evidence cannot confirm the whole change. Check the retailer cart. |
| `partial` | The observed cart differs from the expected result. Review the observed quantities before any new action. |
| `verified` | The write response and a separate full cart read agree with the expected result. This is the only state with `complete: true`. |

Automatic changes require a compatible adapter connection, current access, fixed unit prices, positive stock evidence and an unambiguous cart of unit products. Weight estimates, unconfirmed discounts, inconsistent counts, expired plans and changes in the observed cart or offer prevent automatic application. The executor checks the entire approved group and current cart again before sending. An incompatible executor cannot apply v1 approvals through the original tools.

When increasing an existing line, the reported starting quantity, a fresh cart read and the target must all agree with the preview. For example, approval to add two units to one permits setting three. If the store now reports four, the server skips that increase. A lost response can leave the result unknown even if a later read shows the original quantity. Check the retailer cart manually before requesting a new plan.

V1 verifies quantities and line totals after the change. The retailer has no conditional write. Prices and the cart can still change after the final check. The per-account lock coordinates v1 writers sharing the same local journal. Direct retailer edits and the original tools are outside that lock. No call places an order or takes payment.

The audit log records the v1 outcome separately from response delivery (`ok`, `tool_error` or `rpc_error` in `details.delivery`). Losing access or failing to persist a result after a possible write records `unknown`. A denied request before dispatch records `rejected`. These events omit cart contents, approval references and retry keys.

The versioned SQLite journal lives in a private `.cart-changes-v1` directory appended to the database filename. Move, back up and restore it together with that database while writers are stopped. Keep its directory private and retain the current journal after writes. Restoring an earlier journal can lose a reservation. The journal stores scoped identifiers and hashed retry keys. It drops preview contents at reservation, keeps terminal states and requested-line quantity evidence for replay, and removes unused references more than a day past expiry when another plan or preview is saved. An interrupted reservation becomes `unknown` when checked after restart.

### Household preferences

`list_preferences`, `save_preference` and `remove_preference` manage products the household buys again. The data is shared by every client of the server: you and your family, ChatGPT and Claude.

```json
{ "name": "Milk", "barcode": "7290102398065", "query": "חלב 3%", "quantity": 2, "usual": true, "note": "only 1 L" }
```

- `name` can be in any language and is matched without regard to case.
- `barcode` pins an exact product, and is preferred over `query`: searching a store by barcode returns exactly that product.
- `quantity` is the default amount, and `usual` puts the item in the usual basket.
- `compare_basket` accepts `{ "preference": "milk" }` items, and `usual: true` adds every preference marked usual.
- The preferences live in the database, per person (see Database). A `preferences.json` from older versions is imported on the first start. If the database is unavailable, the server falls back to that file.
- In read-only mode `save_preference`, `remove_preference` and `add_basket_to_cart` are hidden and refused.

### Search cache

`search_all_stores` and `compare_basket` share an in-memory cache (`src/cache.js`). Each key includes the store and query, with a separate context for the configured branch or selected account and session.

- Each store is asked for a fixed batch of up to 20 results, so a cached search serves any `limit`.
- Results are reused for 15 minutes, an empty result for only 1 minute: a store under load answers some searches with nothing, and that must not hide its products for long.
- If a fresh fetch fails, results up to 24 hours old are returned with `stale: true` and `fetchedAt`, instead of an error. An empty answer to a query that found products before counts as a failure: the earlier results are returned, marked stale, and the empty answer is not stored.
- When Shufersal's direct search fails (a timeout or an expired session) and the adapter's search then finds nothing either, that is a store error, not an empty catalog.
- Concurrent identical searches share one fetch, and each store runs at most 4 searches at once.
- Carts, orders and status are never cached.
- `fetchedAt` is the original observation time. A cache hit at any level sets `cached: true` and preserves the remaining lifetime. Stale observations stay stale until a new observation arrives. A basket reports the oldest observation time among its searches, including retries.
- Product checks use the newest fresh observation in the same catalog, whether it came from a name or barcode query. Conflicting observations at the same time require another lookup.
- Versioned catalog lookups request `lookupVersion: 1`, or the `X-Grocery-Lookup-Version: 1` header for batches. They return `value`, `fetchedAt`, `cached` and `stale`. Older callers still receive arrays. A reader receiving an array or an invalid time reports `stale: true` and `fetchedAt: null`, skips recording and requests a new observation on the next search.

### Language

Users may write in Hebrew, Russian or English, while both catalogs are in Hebrew. The server instructions and the `search_all_stores` description tell the client to:

- search with Hebrew requests as written, and translate Russian or English requests into Hebrew search terms first,
- retry with a simpler term or synonym when nothing is found,
- answer in the user's language, showing the Hebrew product names with a translation (none for Hebrew speakers) and prices in ₪.

### Forwarded store tools

Each adapter's tools are listed with their input schemas unchanged. Each name carries a store prefix, and each description starts with the store name:

- Shufersal's 19 tools appear as `shufersal_<name>`, for example `shufersal_view_cart` and `shufersal_add_to_cart`.
- Rami Levy's 10 tools already start with `rami_levy_` and keep their names.

Forwarded calls have a 110-second timeout. Tool annotations are kept. Rami Levy's adapter declares none, so `src/config.js` marks its read tools `readOnlyHint` and its removal tools `destructiveHint`. Without that, ChatGPT would ask for confirmation even before a search. `search_all_stores` is marked read-only. Grocery builds instructions from the same capabilities that determine the tool list. It omits adapter instructions. Read-only sessions offer no changes. A catalog with keyed Rami Levy additions enabled offers that single change and keeps preference writes disabled. In account routing mode refresh `tools/list` after a selection or grant change. Each call checks access again. Grocery cannot place orders or take payment.

For basket delivery costs, use `deliveryPlan` only when its status is `available`. If `optimal` is false, a cheaper plan may exist. When the field is absent, check each store's minimum and fees before quoting `totalWithDelivery` or `overall.withDelivery`.

## Bridge for stdio clients

`src/bridge.js` relays a stdio MCP client to the long-running HTTP server. Claude Desktop, for example, can then share its store sessions and start almost instantly instead of starting its own adapters:

```sh
ssh -T <server> 'docker exec -i grocery-mcp-grocery-http-1 node src/bridge.js'
```

The bridge connects to `GROCERY_BRIDGE_URL` (default `http://127.0.0.1:8791/mcp`), which is the server inside the same container. When the server cannot be reached, each request gets a JSON-RPC error instead of hanging. The bridge exits when the client closes stdin.

## Database

The server keeps its state in SQLite, `grocery.db` under `GROCERY_DATA_DIR` (the `grocery-data` volume in Docker), opened in WAL mode so the HTTP server and one-shot stdio runs can share it. `src/db/` holds:

- `migrations.js`: numbered, append-only migrations, applied in order at start. The SQL avoids SQLite-only features (TEXT ids and timestamps, encrypted values as TEXT), so the database can move to PostgreSQL later with a new driver and a data copy.
- the tables include `users`, `store_accounts` (one Shufersal or Rami Levy login, owned by the person who connected it), `store_access` (who may use which store account, as `owner`, `shopper` or `viewer`), `addresses`, `preferences` (per person), `carts`, `cart_syncs` (per store account, with idempotency keys), `cart_reconciliations` (pending and resolved operations), `audit_log` and `prices`
- `vault.js`: envelope encryption for secrets and personal data. Each value gets its own random AES-256-GCM key, wrapped by the master key `GROCERY_MASTER_KEY`, which lives only in the server's environment. The row and field are bound as associated data, so a value copied elsewhere does not open. Retired keys in `GROCERY_MASTER_KEYS_OLD` keep old values readable after a rotation.
- `bootstrap.js`: run at every start, it adds what is missing. Until sign-in arrives there is one person, the owner, with a store account for each configured store whose login still comes from the environment (`status: environment`). Older `preferences.json` and `price-history.db` files are imported once and renamed with `.imported`.

Tool auditing uses `audit_log` for the tool, the store account, the outcome code, the duration and an optional summary. Search summaries contain store outcomes only. Cart audit rows use `outcome` for the result and `details.delivery` for `ok`, `tool_error` or `rpc_error`. A failed audit write leaves the client response unchanged. Entries are kept for 400 days. If the database cannot be opened, the server logs why and keeps working from the older preference and price files.

### MCP request diagnostics

The combined server and its stdio bridge enable JSON diagnostics on stderr by default. Set `GROCERY_MCP_REQUEST_LOG=0` in the service or bridge environment to disable them. Each HTTP request to `/mcp` gets one `mcp_request` entry, including requests denied before the body is read. A batch gets one entry with `rpc: "batch"`. The two GET protected-resource metadata routes use `rpc: "oauth_metadata"`. Health checks and unrelated routes stay outside these diagnostics. The MCP method `server/discover` has its own category even if the SDK rejects the request. Logged HTTP responses carry a server-generated `x-grocery-request-id` when enabled.

Each entry has UTC time (`at`), the request ID, version, commit, ingress, transport, RPC category, optional tool name from the shipped catalog, HTTP status, and outcome. Unknown methods and tool names use fixed values. A JSON-RPC error or tool result with `isError: true` can appear in an HTTP 200. A disconnect before completion is recorded as `aborted`. The diagnostics omit client-supplied IDs, arguments, response content, URLs, IP addresses and identity or credential data. SQLite audit keeps its own schema and retention policy.

For a cart change, `mcp_request.outcome` describes technical delivery. The separate `cart_outcome` reports `preview`, `rejected`, `unknown`, `unverified`, `partial` or `verified` when a reply is observed. A delivered reply can describe an incomplete change. For basket additions, a verified result must match the requested store, mode, row count, product codes and quantities. Grocery checks the rows in memory and keeps these details out of diagnostics. A missing confirmation must never trigger an automatic repeat.

Diagnostics recognize `plan_basket`, `preview_cart_change`, `apply_cart_change` and `get_cart_change` by name. This does not enable those tools. For `apply_cart_change`, `cart_outcome` can also be `not_sent` or `pending`. A verified result requires a matching v1 preview, a complete response and consistent observed quantities. A missing response or an access error that may have followed dispatch yields `unknown`. Preview identifiers and line details stay out of the log.

The `rami_cart_sync` event keeps the request and operation IDs, timing, replay flag, adapter revision and allowlisted write outcomes. The former `lines` and `totals` are replaced by `counts` (added, removed, rejected, unverified and preview rows, up to 100 in total) and `totals_mismatch`. Product IDs, quantities and amounts stay out of diagnostics. Replay still uses the private cart journal.

The process measures `elapsed_ms`, `auth_ms`, `read_parse_ms` and `sdk_ms` with a monotonic clock. Phases that never start are `null`. Stdio read and parse timing starts at the input chunk containing the end of the frame. For stdio responses the SDK interval runs to the stdout transport write. For notifications it runs to handoff. The bridge and the HTTP listener it calls each generate their own ID. On an authenticated Pi-to-Sentinel relay, `tools/list` and `tools/call` share the Pi ID with a `sentinel-peer` entry whose `dispatch_ms` measures backend processing. These intervals describe work within the server processes. Client, proxy and network delays outside those intervals require measurements at their respective endpoints.

## Account page

With `GROCERY_ACCOUNT_HTTP` set (HTTP mode only), the server also serves `/account`: the owner's profile, delivery address and store logins. It is a server-rendered page in `src/web/`, with no JavaScript.

- **Profile and address:** first name, last name, email and phone are required, and so are city, street, house number and apartment (checked on the server too). The phone number and the address line (house, apartment, floor, entrance, notes) are encrypted with the master key. Name, email, city and street stay readable for delivery-zone lookups.
- **Store logins:** each store account shows its status (`From the server settings`, `Connected`, `Expires soon`, `Expired`, `Needs attention`, `Not connected`), its expiry and its last check.
  - Rami Levy is connected by pasting DevTools' "Copy as cURL" of a logged-in request, the same input as `scripts/set_rami_levy_tokens.py`. Only the tokens are kept, encrypted in the store account.
  - Disconnect deletes the saved login.
  - A login saved here replaces the `.env` one for that store: the adapter's environment is updated and the adapter restarts on its next call. The login warnings follow the new expiry.
  - Shufersal is connected with its email or ID and password. The server passes them to the adapter's host-only `login_with_password` tool (enabled with `SHUFERSAL_PASSWORD_TOOL=1` and never forwarded to clients), which logs in and saves the cookie jar. The server encrypts the jar into the store account. The password is used for that one login and is not stored, logged or shown again. When the session expires, log in on the page again.
  - The adapter renews Shufersal's cookies in its cookie file as it works. The server copies a newer file into the vault every 10 minutes, and restores the file from the vault only when it is missing, for example on a new volume. Disconnecting deletes both.
  - To keep no Shufersal password on the server, remove `SHUFERSAL_USERNAME` and `SHUFERSAL_PASSWORD` from `.env` after connecting, and from the GitHub `production` environment, since deploys write those secrets back into `.env`. Without them the adapter cannot log in by itself, so an expired session means logging in on the page.
- **Local owner access** uses the listener as its boundary:
  - It refuses to start on anything but loopback or the tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48).
  - It answers only to its own address, `localhost`, `127.0.0.1` and the names in `GROCERY_ACCOUNT_HOSTS`, which blocks DNS rebinding.
  - Every form carries a CSRF token and is refused from another origin.
  - Responses send a strict Content-Security-Policy and `Cache-Control: no-store`.
- **Opening it from a computer that is not on the tailnet:** tunnel through SSH to the server, then open `http://localhost:8795/account`:

  ```sh
  ssh -N -L 8795:<tailnet address>:8795 <server>
  ```

### Invited personal account on Sentinel

The opt-in personal account serves `/account` on a separate loopback listener for an HTTPS proxy. It uses a dedicated confidential OIDC client with authorization code, S256 PKCE and nonce validation. The callback uses single-use state bound to the browser's login cookie. The ID token signature, issuer and audience are verified. First sign-in requires an invited email verified by the issuer. The server accepts a verified UserInfo email only when its subject matches the ID token. [OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation) · [Pilot configuration](../deploy/README.md#personal-account-pilot)

First sign-in creates one Grocery profile on Sentinel with zero store grants. Repeat sign-in resolves the stored `(issuer, subject)` binding. Existing owner and household members with a binding keep their profile and existing access rules. In store account routing mode, a verified invited identity with an existing profile can also sign in to MCP. Its store permissions still come from `store_access`. Removing the invitation and restarting the pilot withdraws access based on that invitation. Disabling a user in SQLite also blocks the next request from an open session.

Users edit their own name, phone and delivery address. The verified sign-in email is read-only. Profile and address edits use the existing encryption for phone and address details. Each write checks its origin and a form token tied to the current session. Login cookies last 10 minutes and session cookies last 8 hours. Both are `HttpOnly`, `Secure`, and `SameSite=Lax`. A service restart requires a fresh browser sign-in. User IDs and profiles persist in SQLite.

The signed-in personal account shows each granted store account’s connection status, role and default selection before the profile and delivery forms. The overview reads Pi session metadata in parallel with a short timeout. Saved connection means a login is configured. Open its connection detail page for a live check. Empty and unavailable states have separate messages. The sign-in email is read-only, and the account layout supports narrow screens and the browser’s light or dark preference.

### Personal account stand

From `server/` with Node.js and OpenSSL installed, run the standalone HTTPS fixture or its automated acceptance scenario.

```bash
npm run account:stand
```

Open the account URL printed by the command in a disposable browser profile that trusts the printed test certificate. Choose `first` or `second` at the test issuer. Open another browser profile to inspect the two accounts independently. The fixture creates fresh, separate Sentinel and Pi databases and deletes them on normal shutdown.

```bash
npm run test:account
```

The automated scenario checks first and repeat sign-in, refusal of unknown and disabled users, cookie and callback handling, cross-session form rejection, profile isolation and compatibility with the Pi guard. Set `GROCERY_TEST_SENTINEL_DIR` and `GROCERY_TEST_PI_DIR` to existing writable test mounts when running in a container. The fixture creates a disposable subdirectory in each mount. If the container lacks OpenSSL, point `GROCERY_TEST_TLS_DIR` to a read-only test certificate directory containing `local-cert.pem` and `local-key.pem` for `localhost` and `127.0.0.1`.

### Public registration

When both `GROCERY_PUBLIC_REGISTRATION=1` and `GROCERY_PUBLIC_ENROLLMENT=1`, `/account` offers **Create an account**. Grocery uses local ALTCHA and atomically consumes a five-minute challenge before requesting a confirmation email. The formatted HTML and plain-text parts both offer a 15-minute link and a manual code. The link opens a confirmation page, clears its fragment in the browser, and waits for you to select **Confirm email**. The first valid POST consumes both options. Opening or previewing the link preserves them. If a message does not arrive, wait 15 minutes before trying again. Every queued message counts toward the shared budget, and the request screen remains neutral about delivery and existing accounts.

After confirmation, the same tab opens the compatible Pocket ID enrollment and passes its temporary code through the fragment for body-only exchange. Create your passkey and select **Use passkey**. Pocket ID performs a fresh WebAuthn sign-in and returns the user through the registered OIDC callback. Grocery checks the signed issuer, nonce, audience, fresh passkey method and authentication time, expected subject, verified email and enrollment browser before creating a profile. Update the Pocket ID and mail relay images alongside Grocery before enabling this flow.

The account service emits structured `public_registration` events with a random attempt ID when one is known, a fixed workflow stage, outcome and safe reason. It also retains the existing `registration_mail_failure` event. Logs omit addresses, codes, link proofs, tokens, cookies, OIDC claims and raw URLs.

The new profile has zero store grants and selections. MCP uses its stored identity and explicit store selection. A store owner can grant access through the existing sharing flow. Personal Shufersal can connect through the separately enabled pilot. Reserved owner, household and invited addresses follow existing entry points. An already linked owner or household account requires its existing OIDC subject in public identity mode. Set only `GROCERY_PUBLIC_ENROLLMENT=0` and recreate the account service to close new enrollments and invalidate unfinished callbacks. Keep `GROCERY_PUBLIC_REGISTRATION=1` on account and Sentinel peer services so previously enrolled users retain sign-in and grants. Compose defaults both flags to zero. A direct process launch that leaves the enrollment variable unset inherits the legacy flag for compatibility.

The private account listener accepts the edge's observed IP with a separate ingress secret supplied by file. Limits apply per IPv4 address or IPv6 /64 to challenges, email requests, confirmation, enrollment continuation and normal sign-in. Challenge and email sending also have global budgets. Enrollment and ordinary OIDC sign-in have separate state pools. Assets and protected responses use `no-store`, and the registration routes request exclusion from indexing.

Run the isolated acceptance from `server/`. It requires Node.js and OpenSSL and uses a local HTTPS mail fixture and issuer with disposable SQLite databases.

```bash
node --test test/public-registration.test.js
```

The shared mail limit test solves each ALTCHA challenge in turn, then submits 32 registration requests concurrently.

Enrollment maintenance clears expired email and code data. It attempts reconciliation 20 hours after the first confirmed enrollment expires and reports unresolved attempts after 24 hours. New email requests and confirmations keep that deadline. An existing Grocery identity protects its Pocket ID account and store grants. The private provisioner asks the compatible SQLite-backed issuer to verify the account and absence of passkeys in the same write transaction as deletion. It keeps records with conflicting evidence or unavailable dependencies for another attempt. The maintenance service has SQLite access and a private Unix socket, with the Pocket ID administrator key confined to the provisioner.

Grocery can read its relay Bearer token from `GROCERY_REGISTRATION_MAIL_TOKEN_FILE`. The existing `GROCERY_REGISTRATION_MAIL_TOKEN` setting applies when the file is absent from configuration. For certificates issued by a dedicated CA, `GROCERY_REGISTRATION_MAIL_CA_FILE` sets trust for the relay connection only. The optional Compose overlay mounts both files into the account service.

[Mail and Pocket ID setup](../deploy/README.md#public-registration) · [Private SES relay](../mail-relay/README.md)

## Errors

Errors from the server's own tools are JSON with a stable code:

```json
{ "error": { "code": "NOT_FOUND", "message": "item 1: no saved preference named \"tea\"", "retryable": false } }
```

The codes are:

- `INVALID_ARGUMENT` and `INVALID_QUANTITY` for bad input,
- `NOT_FOUND` for an unknown preference,
- `STORE_UNAVAILABLE` and `STORE_ERROR` for a store problem,
- `STORAGE_ERROR` for an unreadable preferences file, which can be retried,
- the per-item codes of `add_basket_to_cart`, listed above.

Tools forwarded from the store adapters keep the adapters' own messages.

## Startup and failures

- Before answering the client's `initialize`, the server starts all stores, with a limit of 40 seconds, so it can list the available tools.
- A store that fails to start does not stop the server. Its error is the last line the adapter wrote to stderr, for example a missing variable. That error appears in search results, and the store is tried again on its next use. When it comes up later, its tools are added and the client is notified that the tool list changed.
- If an adapter process exits, it is restarted on the next call.
- The server exits when the client closes stdin, and stops its adapters. The SDK's stdio transport does not do this by itself, and the open adapter pipes would otherwise keep the process running.
- Adapter stderr is forwarded with a `[shufersal]` or `[rami-levy]` prefix. The server's own messages use `[grocery]`.

## Sign-in

With `GROCERY_PUBLIC_HTTP` set (HTTP mode only), the server opens a second listener for clients that sign in with OAuth, such as ChatGPT and Claude connectors on a public URL. It is meant to sit behind a reverse proxy with HTTPS. The loopback listener on `GROCERY_HTTP`, which the tunnels and the bridge use, stays without sign-in until they are retired.

The server is an OAuth resource server (`src/auth.js`), not a login service:

- `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` (RFC 9728) name the authorization server, `GROCERY_OAUTH_ISSUER`.
- A request without a token gets `401` with `WWW-Authenticate: Bearer resource_metadata="…", scope="openid email"`, which starts the client's sign-in. The metadata lists the same scopes. A bad token gets `401` with `error="invalid_token"`.
- Tokens are JWTs. Each is checked against the issuer's keys, found through its discovery document and cached for 10 minutes, with an unknown key id refetching them. The checks cover the signature (asymmetric algorithms only), `iss`, `aud` (the public URL's `/mcp`, or `GROCERY_OAUTH_AUDIENCE`), `exp` and `nbf`. Clients ask for that audience with the RFC 8707 `resource` parameter.
- The token's subject is a sign-in identity (`identities`, migration 2) linked to a person. On first sign-in a verified email links it: the token's `email` claim when `email_verified` is true, otherwise the issuer's userinfo endpoint, called once with the token and only trusted for the same subject: the owner's address (`GROCERY_OWNER_EMAIL`) links to the owner, and an address in `GROCERY_OAUTH_USERS` creates that person and gives them the owner's store accounts in their role. Anyone else gets `403`, and so does a person later removed from the list or disabled.
- Each person gets their own preferences and audit trail. A `viewer` gets the read-only tools; the owner and a `shopper` get all of them, on the shared store accounts.

The provider must issue JWT access tokens, support RFC 8707 resources, answer userinfo for tokens with the `openid` and `email` scopes, and offer a way for clients to register. Pocket ID does this with Client ID Metadata Documents (CIMD), which ChatGPT and Claude use. Its CIMD allowlist must include the clients' metadata URLs, and the Grocery API must be granted to CIMD clients.

### Deploying sign-in

A checklist for the public URL with Pocket ID, using `example.com` as a placeholder. The files are in [`../deploy/`](../deploy/README.md).

1. **DNS**: point `grocery.example.com` and `id.example.com` at the server's public address (A and AAAA records).
2. **Pocket ID**: in `.env`, set `POCKET_ID_URL=https://id.example.com` and `POCKET_ID_ENCRYPTION_KEY` (`openssl rand -base64 32`). Start it with `docker compose -f compose.yaml -f compose.tunnel.yaml --profile auth up -d pocket-id`. It listens on `127.0.0.1:1411` only. The URL cannot change later without re-registering passkeys, which are bound to its domain. The image runs as user 65532, so give it the data volume first: `docker run --rm --entrypoint chown -v <volume>:/d <any image> 65532:65532 /d`. Start it once by hand: from then on each deploy restarts it too, and recreates it only when a release changes its image or settings.
3. **TLS and proxy**: copy `deploy/nginx/grocery.conf.example`, replace the domains, and get certificates with `sudo certbot --nginx -d grocery.example.com -d id.example.com`. Check with `sudo nginx -t`, then reload.
4. **First admin and passkeys**: the first visitor to `/setup` becomes the admin, so keep the Pocket ID host reachable from the LAN only until this step is done. Open `https://id.example.com/setup`, create the owner account and register a passkey. Add each other person with the email from `GROCERY_OAUTH_USERS`, and have them register their own passkey.
5. **Verified email**: the server links a first sign-in only by a verified email. Turn on email verification in Pocket ID, or mark the owner's and each person's address as verified in the admin UI.
6. **The Grocery API**: under Administration → APIs, create an API whose resource is exactly `https://grocery.example.com/mcp`, which cannot be changed later. Allow the `openid` and `email` scopes, and turn on "Allow all metadata document clients", so that ChatGPT and Claude, which register through CIMD, are granted it.
7. **CIMD**: in the admin UI under Application Configuration → OIDC, enable Client ID Metadata Documents and add the clients' metadata URLs to the allowlist. Keep this in the UI: the `CIMD_URL_ALLOWLIST` variable only works with `UI_CONFIG_DISABLED=true`, which locks the admin settings. Set `POCKET_ID_METADATA_HOSTS` to the hosts those documents are fetched from (for example `chatgpt.com,claude.ai`). Confirm the exact hosts in Pocket ID's log on the first connect.
8. **Grocery**: set `GROCERY_PUBLIC_HTTP=127.0.0.1:8796`, `GROCERY_PUBLIC_URL=https://grocery.example.com`, `GROCERY_OAUTH_ISSUER=https://id.example.com`, `GROCERY_OWNER_EMAIL` and `GROCERY_OAUTH_USERS`, then restart `grocery-http`. `https://grocery.example.com/.well-known/oauth-protected-resource/mcp` should name the issuer, and `https://grocery.example.com/mcp` without a token should answer 401.
9. **Connect**: add `https://grocery.example.com/mcp` as a connector in ChatGPT or Claude and sign in with the passkey.

## HTTP mode

With `GROCERY_HTTP=127.0.0.1:8791`, the server listens at `http://127.0.0.1:8791/mcp`:

- It is stateless. Each `POST /mcp` gets a fresh MCP server and transport, and returns a JSON response. All requests share the same long-running store processes, so stores start once, not once per client.
- `GET /health` returns `{"ok":true}` with the version, commit and build date. Other paths return a plain-text 404, and other methods on `/mcp` return 405. The 404 is plain text because OpenAI's tunnel-client probes the `/.well-known/oauth-*` paths and tried to read a JSON 404 as OAuth metadata. Bodies are limited to 4 MiB.
- On a loopback address, requests whose `Host` header names another host are rejected with 403, which guards against DNS rebinding.
- It keeps running when stdin closes, so it can run as a detached service. Stdio mode exits instead.
- A request whose `MCP-Protocol-Version` header names a version the SDK does not support gets HTTP 400, as the MCP specification requires. ChatGPT's newer `server/discover` probe is sent that way and is answered with 400, after which ChatGPT falls back to `2025-11-25` and connects normally. With a supported version, `server/discover` gets the standard JSON-RPC "Method not found". Support arrives with an SDK update, which Dependabot proposes.
- In stateless mode, notifications such as a changed tool list are not pushed. Clients see newly started store tools the next time they list tools.

`../compose.tunnel.yaml` runs this mode as the `grocery-http` service for ChatGPT. See [`../tunnel/README.md`](../tunnel/README.md).

### Private Sentinel mode

`src/sentinel.js` runs the same MCP protocol on loopback with `server_info`, `account_status`, `search_all_stores`, `compare_basket`, `list_preferences`, and `price_history`. Basket matching, the search cache, and price observations stay on Sentinel. The basket tool accepts catalog items and saved preferences. The regular Pi MCP provides shopping history and the full set of store cart tools.

`src/pi-gateway.js` serves `POST /catalog/v1` on the Pi's tailnet address. It checks the TCP peer and accepts batches of up to 16 lookup, delivery, account summary, or health operations. The gateway limits bodies to 16 KiB and lookup strings to 256 characters, with up to four batches and eight operations in progress. It has a 32-second deadline for validated batches. Adapter fallback and account status use three allowlisted tools on the Pi's loopback MCP. Account status reports store state, login flags, and generic warnings.

Set `GROCERY_SENTINEL_RAMI_CART=1` on both private services to enable `add_basket_to_cart` for Rami Levy through `POST /cart/v1`. A real addition requires an `idempotency_key`; previews can omit it. The route accepts one validated request body up to 64 KiB and uses the same peer check as the catalog. Pi's regular MCP uses its existing account, cart and journal. If the reply is lost between Sentinel and Pi, `CART_SYNC_UNCONFIRMED` tells the client to repeat the exact arguments with the same key. Pi's journal replays the saved result or returns the relevant journal error. Preference writes remain disabled on Sentinel.

Sentinel's `/health` reports the MCP build, SQLite migration and WAL mode, gateway reachability, and the Pi loopback MCP status. Local SQLite readiness determines the HTTP status. During a Pi outage, history by barcode or product ID remains available, cold searches show unavailable stores, and any stale prices carry the existing cache markers. The next catalog request reconnects once the path is restored. See the [two-host deployment guide](../deploy/README.md#private-sentinel-and-pi-deployment).

### Authenticated cutover backend

`src/peer.js` listens on a named tailnet IPv4 and verifies the other service using mutual TLS, a private CA, a pinned leaf certificate fingerprint and the actual peer IP. The Pi relay takes the identity from its authenticated MCP server factory. The private peers check the current user and intersect account grants by store and account ID. Pi also checks its configured member role and the account actually bound to the adapter. A viewer or an account grant with role `viewer` cannot mutate that account. The end user's bearer token stays at the existing ingress.

`src/cutover.js` combines Sentinel's central preferences, price history, search and comparison with Pi's current adapter catalog, delivery and cart tools. Basket comparison uses the caller's Sentinel preferences, including when it reads order lines through Pi. Both stores and the legacy optional cart key remain available for an allowed caller. Pi owns store mutations and the cart journal. A keyed retry uses the same key and arguments. When a reply is lost for an unkeyed write, inspect the cart before submitting another addition. Central preferences and history still work during a store-peer outage, and `tools/list` returns the central tools during that outage. See the [opt-in setup](../deploy/README.md#authenticated-cutover-backend).

The [central write guard](../deploy/README.md#guard-the-pi-database-during-cutover) is an explicit database operation. On the guarded Pi file, SQLite rejects central writes from any ordinary database connection. Existing reads, store session updates and cart journal writes still work. Enable the guard only after draining the former central writers.

Put the Pi [deploy gate](../deploy/README.md#hold-single-host-deployments-during-cutover) on hold before switching. The release workflow's single-host Compose configuration cannot recreate the two-host route.

When `GROCERY_SENTINEL_BACKEND=1`, Pi starts with the guard and existing store bindings. It disables local price tracking. The existing token verifier runs on Pi. Sentinel links verified subjects to users already present in the cutover database and updates their sign-in timestamps. The private account page reads and saves the owner's profile and address on Sentinel. It also serves Pi's store login controls when Sentinel is unreachable.

`GROCERY_SENTINEL_LEGACY_OWNER=1` retains the existing shared owner context for trusted callers on Pi's IPv4 loopback listener. That listener returns HTTP 503 by default with the cutover backend. Shared requests use the same owner ID and server read-only policy. The public listener still requires a verified token for each request. See the [account configuration](../deploy/README.md#authenticated-cutover-backend).

### Store account selection

With `GROCERY_STORE_ACCOUNT_ROUTING=1` on both peers, `list_store_accounts` shows the caller's grants and saved selections. Use `select_store_account` with the store and an allowed `store_account_id`. Sentinel records the choice and asks Pi to confirm local readiness. An expired or unavailable selection returns an error containing `storeAccountId`. The choice is retained so the next call still targets that account. Retrying selection checks readiness again.

After explicit selection, supply `store_account_id` on store writes. Retry with the original account ID, arguments and `idempotency_key` where the tool accepts one. If the user switched accounts, the retry returns `ACCOUNT_SELECTION_CHANGED`. Missing IDs return `ACCOUNT_ID_REQUIRED`. Store grants are checked on the next call after revocation, including on an existing MCP session. Joint search and basket comparison continue returning the working store's results when another selected account fails. The failed store carries its error code and account ID when available.

Pi keeps each new account's encrypted session, cart and operation journal under a separate directory. A keyed Rami Levy replay stays in that account's journal. Implicit legacy calls accept the existing arguments and use their original local bindings. They keep Shufersal's configured password fallback and Rami Levy's public catalog behavior when a legacy session expires. New accounts require their own valid session. See [configuration and schema rollback](../deploy/README.md#store-account-routing).

### Store account routing stand

From `server/`, run the automated stand using Node.js and OpenSSL.

```bash
npm run test:store-routing
```

The stand starts two private mTLS peers and a test HTTPS OIDC issuer. One Pi peer hosts the stable Rami Levy accounts `stage2-rami-A` and `stage2-rami-B`, with different carts and different prices for the same mock product. The test compares complete carts through MCP and directly in the fake adapter database, drops a reply after the journal commits, checks replay across a peer restart and restores both carts. The JSON diagnostic captures cart snapshots, counts and error codes for comparison.

Set `GROCERY_TEST_SENTINEL_DIR` and `GROCERY_TEST_PI_DIR` to separate writable test mounts to run against a pinned image. For images without OpenSSL, use `GROCERY_TEST_TLS_DIR` as above. Set `GROCERY_TEST_PEER_TLS_DIR` to a read-only fixture directory with `ca.pem` and a `.pem` and `.key` for `pi`, `sentinel` and `other`. These throwaway certificates are signed by the test CA and carry the `127.0.0.1` IP SAN with server and client authentication. The test files from the same commit can be mounted read-only under `/app/server/test`.

### Personal Shufersal login

The optional web flow ties one Shufersal account to the invited user's Grocery profile. The account page checks the browser session, exact origin and CSRF token before opening a five-minute form. Submitting the form sends credentials to the Pi-only handler under the same HTTPS origin. Pi confirms the unused permit with Sentinel for the browser session, owner and account ID. Sentinel receives the connection status and expiry through mTLS. The password is used for that sign-in and discarded.

Pi opens an isolated candidate adapter for password sign-in and opens a fresh adapter for the control read. After a confirmed read it stores the session with its Pi master key. The live adapter's working cookies stay in Pi's temporary filesystem. Rotated cookies from a successful call are saved only while that adapter still holds the active session. A refused login, failed verification or uncertain result leaves the active session and expiry intact. A newer attempt or disconnect invalidates the earlier permit. Disconnect also clears the local session. If Pi is unreachable during a disconnect, Sentinel pauses that account's store requests and retries the disconnect when its owner returns to the account page.

Successful first verification grants the owner access and selects the account if the owner has no Shufersal selection. Reconnecting preserves the same `store_account_id`. The existing owner's Shufersal binding retains its local password fallback. See the [paired pilot settings](../deploy/README.md#personal-shufersal-pilot).

### Personal Shufersal stand

From `server/`, run the isolated stand with Node.js 22 and OpenSSL.

```bash
npm run test:shufersal-login
```

The stand uses the same test issuer, TLS directories and separate role mounts as the store routing test. The two Shufersal fixtures have distinct carts. A local retailer stub controls login replies and verification reads. It captures only synthetic snapshots and counters. The test exercises connection and replacement, expired permits, interrupted attempts, disconnect recovery, account isolation and detection of synthetic credentials in responses and logs.

### Sharing store accounts

With `GROCERY_STORE_ACCOUNT_ROUTING=1`, **Store accounts** in the personal account page lists the caller’s available accounts and their saved choices. **Manage access** appears for the owner of each account. Enter a recipient’s verified Grocery sign-in email and choose `shopper` or `viewer`. The recipient needs an active Grocery profile. Each grant refers to one `store_account_id`. Only the store account owner can grant, change or revoke access, reconnect the login, or disconnect it.

A shopper can change the shared cart and a viewer can read it. Each person can choose the shared account from the web page or with `select_store_account` under their existing MCP permissions. The choice is saved on Sentinel. Pi serves the account’s existing cart. Granting access keeps the recipient’s previous choice until the recipient selects a different account.

Set the same role again to keep it, or select another role to change it. Revocation takes effect on the next MCP request, including an open session. If the revoked account is still selected, the user must choose another available account before using that store. An operation pinned to the old ID receives `FORBIDDEN`. The browser also refuses an old selection form for that ID. The existing family route uses its current store grants and preserves its implicit selection. See the [deployment settings](../deploy/README.md#shared-store-accounts).

Run the shared-account fixture from `server/` with Node.js 22 and OpenSSL.

```bash
npm run test:store-sharing
```

It connects three Shufersal accounts through test HTTPS OIDC and local mTLS. The owner grants access using the web forms. The test covers a shared cart change, denial of viewer writes, revocation during an existing session, selection after revocation and complete cart restoration.

### Selected account status

With store account routing enabled, `account_status` checks both stores by default. Pass `store` to check only `shufersal` or `rami-levy`, or `store_account_id` to check a selected account. The response retains `stores`, `warnings` and `checkedAt`. Each entry reports `code`, `state`, `loggedIn`, `expiresAt`, `message`, the account ID when known, and an `action` when available.

`selection` distinguishes `explicit`, `default`, `none` and `unknown`. `loginSaved` can be true, false or null when unknown. `liveCheck` reports `verified`, `unchecked`, `missing`, `expired`, `rejected` or `unavailable`. Only verified access can yield `access: "read"` or `access: "write"`. Other states return `none` or `unknown`. `nextAction` suggests one step, such as checking the login, viewing the cart, previewing changes or contacting the owner. Use only actions in the current tool list.

`select_store_account` saves a choice before checking readiness. Its `state: "ready"` confirms the binding and leaves the login unchecked. Call `account_status` even if the readiness check failed. A revoked account stays selected until the user explicitly changes it.

| Code | Meaning |
| --- | --- |
| `ACCOUNT_CONNECTED` | A connection is saved. Only `loggedIn: true` records a successful live check. |
| `ACCOUNT_EXPIRING` | The saved session expires in at most seven days. The threshold includes exactly seven days before expiry. |
| `ACCOUNT_RECONNECT_REQUIRED` | The session is missing, expired, or the store explicitly refused it. `reason` identifies the case. The expiry instant counts as expired. |
| `ACCOUNT_STATUS_UNAVAILABLE` | The check could not establish session health. Retry after the store or private link recovers. If Pi could not confirm a legacy binding, its ID is omitted. |
| `ACCOUNT_ACCESS_REVOKED` | Access to the saved selection ended. Select an available account if allowed, or contact the owner. |
| `ACCOUNT_NOT_SELECTED` | At least one account is granted but none is selected. Follow `nextAction`. |
| `ACCOUNT_CONNECTION_REQUIRED` | The personal Shufersal pilot can open a first connection for a user without a Shufersal grant or selection. Use `action.type: connect` and its HTTPS URL. |
| `ACCOUNT_SELF_SERVICE_UNAVAILABLE` | A store has no connection for this user and self-service sign-in is unavailable. Ask the Grocery administrator about access. |

Pi reads the active session and expiry for that binding, including Shufersal cookies refreshed during normal calls. The live Shufersal check uses a read-only store request. A confirmed rejection can be remembered for that specific session. A timeout, challenge or network failure leaves it intact. Search and basket comparison attach `accountStatuses` using the latest Pi metadata and keep the string array `accountWarnings` when attention is needed. These metadata reads show `loggedIn: null` when they have no live confirmation. Joint catalog requests can still return the other store when one account is unavailable.

Set `GROCERY_PERSONAL_ACCOUNT_ORIGIN` on the Sentinel peer to add HTTPS action links. The account page checks the current grant again after Grocery sign-in and opens the requested account without changing the MCP selection. A personal Shufersal owner can start sign-in again from that page. A shopper or viewer is directed to the account owner. A legacy owner uses their existing login workflow.

In the personal Shufersal pilot, a Grocery MCP user without a Shufersal grant can follow the first-connection URL. Pocket ID returns to the Shufersal connection page. Continue there to open the existing Pi credential form. Grocery grants access after the verification read succeeds and selects the new binding when there is no saved Shufersal selection. The personal account shows the status of Rami Levy self-service until the user has a Rami Levy grant, then shows the granted account's card. Joint search and comparison keep the available store's results and return the missing store's action in `accountStatuses`. A one-store query reports only that store's action.

Run the isolated status and OIDC fixture from `server/` with Node.js 22 and OpenSSL.

```bash
npm run test:store-account-status
```

To include the mobile-browser scenarios, set `GROCERY_TEST_PLAYWRIGHT_ENTRY` to an installed Playwright `index.mjs` and run the same command. Use Playwright Chromium or set `GROCERY_TEST_CHROMIUM_CHANNEL=chrome` to use an installed Chrome. The fixture follows the first-connection URL from MCP, signs in on mobile, connects a synthetic session through Pi, and reads the automatically selected cart over MCP. It also covers returning owners and shoppers. Both the browser scenarios and the HTTP fixture use signed test OIDC, two private peers, synthetic retailers and disposable databases.

## Configuration

The adapters read their own variables, listed in the root `.env.example`. The server passes its full environment through to them. The server itself reads:

| Variable | Default | Meaning |
|---|---|---|
| `GROCERY_STORES` | `shufersal,rami-levy` | Stores to run, comma-separated |
| `GROCERY_CART_CHANGES_V1` | `0` | Set to `1` to enable [versioned cart changes](#versioned-cart-changes) with explicit account selection. |
| `GROCERY_SHUFERSAL_ENTRY` | `upstream/shufersal-cart/bin/shufersal-mcp.mjs` | Shufersal adapter entry point, relative to the repository root |
| `GROCERY_RAMI_LEVY_ENTRY` | `upstream/rami-levy-mcp/dist/index.js` | Rami Levy adapter entry point, relative to the repository root. Combined cart writes load its sibling `store.js`, `client.js` and `tools.js` adapter modules. |
| `GROCERY_RAMI_LEVY_SEARCH` | catalog | Set to `adapter` to search Rami Levy through the adapter's tool instead of its catalog API |
| `GROCERY_SHUFERSAL_SEARCH` | direct | Set to `adapter` to always search Shufersal through the adapter's tool |
| `GROCERY_SHUFERSAL_ORIGIN` | `https://www.shufersal.co.il` | Shufersal origin override, used by the tests |
| `GROCERY_RAMI_LEVY_CATALOG_URL` | Rami Levy's catalog API | Catalog endpoint override, used by the tests |
| `GROCERY_DATA_DIR` | `<repo>/.data` locally, `/data/grocery` in Docker | Where `preferences.json` and `price-history.db` are kept |
| `GROCERY_PREFERENCES_FILE` | `$GROCERY_DATA_DIR/preferences.json` | Exact preferences file, used by the tests |
| `GROCERY_DATABASE_FILE` | `$GROCERY_DATA_DIR/grocery.db` | Exact database file, used by the tests |
| `GROCERY_MASTER_KEY` | unset | Master key for encrypted values, `1:<32 bytes base64>`; keep it only in the server's environment |
| `GROCERY_MASTER_KEYS_OLD` | unset | Retired master keys, comma-separated, still used to open older values |
| `GROCERY_OWNER_EMAIL` | unset | Email recorded on the owner, the first person in the database |
| `GROCERY_ACCOUNT_HTTP` | unset | `host:port` for the account page; loopback or a tailnet address only |
| `GROCERY_ACCOUNT_HOSTS` | unset | Extra host names the account page answers to, comma-separated |
| `GROCERY_SHUFERSAL_DELIVERY_FEE`, `GROCERY_RAMI_LEVY_DELIVERY_FEE` | live or the site's figure | Delivery fee per order in ₪, overriding what is read |
| `GROCERY_SHUFERSAL_MINIMUM_ORDER`, `GROCERY_RAMI_LEVY_MINIMUM_ORDER` | none, ₪50 | Minimum order in ₪ |
| `GROCERY_SHUFERSAL_SERVICE_FEE`, `GROCERY_RAMI_LEVY_SERVICE_FEE` | none | Service fee per order in ₪, added to the delivery fee |
| `GROCERY_HISTORY_FILE` | `$GROCERY_DATA_DIR/price-history.db` | Price history file, used only when the database is unavailable, and by the tests |
| `GROCERY_PRICE_HISTORY` | on | `off` stops recording prices and hides `price_history` |
| `GROCERY_PUBLIC_HTTP` | unset | `host:port` for the signed-in listener (see [Sign-in](#sign-in)); needs the next two |
| `GROCERY_PUBLIC_URL` | unset | The public `https://` origin in front of that listener |
| `GROCERY_OAUTH_ISSUER` | unset | The OpenID provider whose tokens are accepted |
| `GROCERY_OAUTH_AUDIENCE` | `$GROCERY_PUBLIC_URL/mcp` | The audience tokens must carry |
| `GROCERY_OAUTH_USERS` | unset | Who besides the owner may sign in: `email:shopper` or `email:viewer`, comma-separated |
| `GROCERY_HTTP` | unset, which means stdio | Serve Streamable HTTP on `port` or `host:port`. The host defaults to `127.0.0.1`. |
| `GROCERY_READ_ONLY` | off | When `1`, only tools annotated `readOnlyHint` are listed, and other forwarded tools are refused. `search_all_stores` always works. |

Each adapter runs with its own folder as the working directory. The container image keeps the repository layout, so the defaults work both locally and in Docker.

## Run locally

This needs Node 22.13 or newer. From the repository root:

```sh
git submodule update --init --recursive
(cd upstream/rami-levy-mcp && npm ci)      # also builds dist/
(cd upstream/shufersal-cart && npm ci)
cd server && npm ci
npm start
```

The server talks MCP over stdio, so in practice an MCP client starts it. Set the store variables in the environment first. Without them the server still starts, and the affected store reports why it is unavailable.

With Docker, run `docker compose run --rm -T grocery` from the repository root. See the root README.

## Tests

```sh
npm test           # all tests
npm run coverage   # with coverage thresholds: 95% lines, 80% branches, 85% functions
npm run lint       # ESLint
```

The tests use stand-in adapters from `test/fixtures/`, so they need no credentials or network access:

- `catalog-observations.test.js` and `history.test.js` cover observations across midnight, cache refills and failures, compatible lookup formats, conflicting prices, isolated account histories and median rounding.
- `normalize.test.js` covers size, price, barcode and promotion parsing, both stores' result shapes, weighed items, error reporting, sorting and barcode grouping. The cases come from live search results.
- `http.test.js` runs the server in HTTP mode with stdin closed. It also checks catalog search against a local stand-in for the catalog API, including the store and User-Agent sent and the barcode pairing. It covers listing tools and annotations, search, two clients sharing one store process, 404, 405, 400 and a foreign `Host` header, and read-only mode.
- `shufersal-search.test.js` covers cookie matching (domain, path, expiry, secure), the direct search against a local stand-in, raw result mapping, promotion parsing, Rami Levy branch stock, and falling back to the adapter.
- `accounts.test.js` covers token expiry, warning thresholds, which errors count as login failures, and live status checks for healthy, logged-out, failing and hung stores, where a hung or failing probe reports `unknown` and leaves no lasting warning. `http.test.js` also runs `account_status` and the warnings end to end, and runs the bridge with a stdio client, including exit on disconnect and an unreachable server.
- `preferences.test.js` and `order.test.js` cover preference storage, validation and resolution into baskets, and both stores' cart paths, including failures, refused products and dry runs.
- `basket.test.js` covers the cache (TTL, stale fallback, merged loads), the concurrency limiter, match selection, promotion pricing, basket totals and a failing store.
- `basket-pricing.test.js` checks stock, pack counts, weight validation, promotion expiry, proportional allocation and subset pricing. `delivery-plan.test.js` compares small synthetic baskets against an independent exhaustive search and checks incomplete and limited searches.
- `basket-constraints.test.js` checks multipack size and count, decimal rounding at half a pack, and the handling of missing product codes and invalid lines in past orders.
- `matching.test.js` replays live search results from both stores, saved on 2026-11-25 in `fixtures/catalog-2026-11-25.json`, through `compare_basket`. It checks the product-matching cases from the 0.6.1 QA review (GROC-001 to GROC-006): no veal for bananas or glassware for water, strict percentages, no unrequested variants, and no cheapest store or split total for items that are not like for like.
- `http-server.test.js` and `rami-catalog.test.js` test the HTTP listener and the catalog client in process, including error paths such as challenge pages, HTTP errors, refused connections and timeouts.
- `server.test.js` starts real child processes. It covers startup failure messages, restart after an adapter exits, partial results when one store fails or hangs, tool forwarding and prefixes, exclusion of adapter instructions, and exit when stdin closes.
- `capabilities.test.js` checks tool visibility and refusals, account status, revocation during a check, evidence for cart outcomes and diagnostic privacy.

## Files

| File | Purpose |
|---|---|
| `src/index.js` | Entry point: starts the stores, then serves stdio or HTTP, and handles shutdown |
| `src/tool-outcomes.js`, `src/mcp-request-log.js` | Classify tool results and emit bounded request and cart diagnostics |
| `src/app.js` | Builds an MCP server: tool listing with annotations, read-only filtering, call routing and instructions |
| `src/sentinel.js`, `src/pi-gateway.js`, `src/catalog-rpc.js`, `src/cart-rpc.js` | Private MCP and dedicated catalog and keyed cart RPC |
| `src/sentinel-backup.js` | SQLite online backup, encryption, verification and restore |
| `src/http.js` | Stateless Streamable HTTP listener with health check, body limit, Host check and optional sign-in |
| `src/auth.js` | Sign-in for the public listener: protected-resource metadata, the 401 challenge and JWT access-token checks |
| `src/config.js` | Store definitions and adapter entry points |
| `src/cart-changes.js`, `src/cart-change-checks.js`, `src/cart-change-scope.js`, `src/approved-cart.js`, `src/db/cart-changes.js` | V1 tool contracts, price and cart checks, adapter context, guarded execution and durable reservations |
| `src/stores.js` | `StoreClient`: one adapter process, with startup, restart and stderr capture |
| `src/search.js` | `search_all_stores`, per-store cached search and barcode grouping |
| `src/basket.js` | Basket matching, comparison, totals and delivery plan |
| `src/basket-pricing.js` | Group pricing, allocation in agorot and bounded search across store assignments |
| `src/delivery.js` | Delivery fees and minimum orders: configured, read live from Shufersal's slot list, or the store's published figures |
| `src/match.js` | Word matching shared by search and baskets: query terms, unit words, abbreviations, unrequested variants and choosing the best candidates |
| `src/accounts.js` | `account_status`, Rami Levy token expiry and remembered login failures |
| `src/bridge.js` | stdio-to-HTTP relay for clients such as Claude Desktop |
| `src/order.js` | `add_basket_to_cart`: one bulk add per store |
| `src/shufersal-cart.js` | Groups repeated Shufersal additions and verifies returned cart quantities |
| `src/preferences.js` | Household preference store and its three tools |
| `src/web/` | The account page: profile, address and store logins, with its listener guard, CSRF and page markup |
| `src/shufersal-session.js` | Reads and writes the Shufersal adapter's cookie jar for the session vault |
| `src/rami-curl.js` | Reads a Rami Levy login from DevTools' "Copy as cURL" |
| `src/db/` | Database: migrations, encryption vault, people, sign-in identities and store accounts, preferences, audit log, cart sync journal and import of older files |
| `src/history.js` | Price history: SQLite recording, `price_history` and the daily preference tracker |
| `src/version.js` | Version from `package.json`, and build info: commit, build date, image tag and upstream commits |
| `src/cache.js` | Search cache with stale fallback, and the per-store concurrency limiter |
| `src/catalog-lookup.js` | Versioned lookups, cache contexts and public error handling |
| `src/normalize.js` | Converts each store's results to the shared shape, and parses sizes, prices, barcodes and promotions |
| `src/shufersal-search.js` | Direct Shufersal search with the adapter's saved session, read-only |
| `src/rami-catalog.js` | Client for Rami Levy's public catalog search |
| `src/rami-cart.js` | Runs the pinned adapter's Rami Levy cart handlers and captures the sync outcome |
| `src/rami-cart-confirmation.js` | Checks independent snapshots, reconciles proven quantities and reports verification |
| `src/reconcile-rami-cart.js` | Local operator command to compare a complete retailer snapshot and resolve an uncertain cart write |

`src/app.js` uses the SDK's low-level `Server` class to publish the adapters' JSON Schemas. The combined server adds `idempotency_key` to the supported Rami Levy write tools.

## Adding a store

1. Add the adapter under `upstream/` as a submodule.
2. Add a `STORE_DEFS` entry in `src/config.js`, with its label, tool prefix, entry point, search tool name, result limit and normalizer.
3. Write a normalizer in `src/normalize.js` and test it on real search output.
4. Add the store's build stage, its copy into the `grocery` image and its data volume in the root `Dockerfile` and `compose.yaml`. Then add its id to `SEARCH_TOOL`'s `stores` enum.
