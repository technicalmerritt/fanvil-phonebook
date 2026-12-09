# TM Stock Take + Target Baskets

Two jobs, one small app on the TrueNAS box:

1. **Stock take scanner.** Scan everything in the shop with the phone camera or the USB scanner on the counter PC. It counts each item into Syncro, adds anything missing (using Target data, a barcode database, or a photo of the box), and finishes with a review of what wasn't scanned.
2. **Syncro PO → Target basket.** Make a Target PO in Syncro, type `BASKET` in General Notes, and a basket appears on Target's website a few minutes later. You check it and place it there yourself. When Target dispatches, the tracking goes on the PO.

Nothing is written to Syncro unless you tap a button (or, for baskets, type `BASKET` on the PO yourself), and every change is logged so it can be undone. The app never submits a Target order.

---

## Using it

### Stock take
1. Open it: **counter PC** `http://<truenas-ip>:3000`, **phone** `https://<truenas-ip>:3443` (see "Phone camera" below).
2. Tap **Start stock take**. It stays open until you tap **Finish**, so you can spread it over several days and switch between phone and PC.
3. Tap **Area** and type where you are (e.g. `iPhone drawer 3`). Products you count get that as their location in Syncro if they haven't got one; if they already have a different one, it asks once for that area and uses your answer for the rest.
   - **Small stock takes are fine.** Do one drawer or one wall at a time: start a stock take (name it, e.g. "iPhone screens"), set the **Area**, count, then **Finish**. Review only offers to zero products in the areas you chose, never the rest of the shop. With no area set, Review covers the whole shop.
   - **Interrupted?** The stock take stays open. The scan screen shows what you counted last, where, and when.
4. Scan an item:
   - **In Syncro:** type how many there are and press **Enter** (or tap **Save**). The first save *sets* the quantity. Scanning the same item again *adds* to it, so you can also scan items one at a time. Under the count it says what Syncro has now and what saving will make it, and warns if that's a big change. **+** and **−** change the count by one.
   - **Scanned the next item before saving this one?** Nothing is lost and nothing is saved behind your back. The app beeps and asks: **Save it and carry on**, or **Don't count it**. The next item then comes up by itself. A scan is always treated as a scan, even if the cursor was in the count box or a name box.
   - **Counted wrong?** Scan or tap the item again and tap **Counted wrong? Change the total**. Type the right total and Syncro is corrected by the difference.
   - **Not in Syncro:** the form fills itself in from Target or the barcode database. Check it, tap the supplier and tap **Add to Syncro**. If nothing is found, tap **📷 Photo of the box** and the details are read off the packaging.
   - **Same part from another supplier** (e.g. an iPhone 12 screen that usually comes from Replacebase, but this one's from MobileSentrix): tap **Already in Syncro… find it**, search, then tap **Same part, add as extra barcode**. From then on both boxes count as the one product, with your one price.
   - **Don't know the cost?** Leave cost and retail blank and keep scanning. It goes on the **Needs a price** list on the Review screen (see below).
   - **Outer box / multipack:** tap **× 1** first and enter how many are inside.
   - **Not stock** (customer's item, repair spares, not for sale): tap **Not stock: skip this item**. It's skipped from then on.
   - **No barcode** (loose cables, used parts, refurbs): tap **No barcode**, search for it or create it, then **Print label**. The label scans like any other barcode.
   - **Same barcode on two products:** you'll be asked which one it is, and can switch the others off.
   - **Laptops and other serialised items:** scan or type each serial number.
5. Made a mistake? Every save shows **Undo** for a few seconds, and everything is on the **Review** screen.
   - **Sounds:** a short beep means saved, two notes mean a new item, a low buzz means something needs you. Switch them off under **☰ More**.
   - **Camera:** it stays open between items, and has a torch button on phones that allow it. The screen stays awake while a stock take is open.
6. **Pricing new items in one go:** on **Review → Needs a price**, tap **Copy list for Claude in Chrome**. On the PC, log in to the supplier's website, paste the list into the Claude side panel, and it fills in your cost for each item. Paste its table back into the box, tap **Check**, then **Save prices to Syncro**. Retail is suggested from cost if Claude leaves it blank. Each price change can be undone.
7. When you're done, tap **Review**:
   - **Not scanned but in stock:** things Syncro thinks you have that you didn't scan. Untick anything that really is there, then tap **Set ticked items to 0**.
   - Tap **Finish stock take**. **Download this stock take as a spreadsheet** gives you every product counted, what Syncro said before and the value. Old stock takes are listed under **☰ More → Past stock takes**.

**Quick count** (the chip on the scan screen, or ☰ More): each scan of a known item adds 1 and saves on its own, with no tap. Handy for shelves of single items. It's off by default.

**On your phone's home screen:** open the app in the phone's browser, then *Add to Home Screen* from the browser's menu. It opens full screen with its own icon.

### Price tickets

Menu (☰) → **Make price tickets**. Branded shelf and window tickets in A4, A5, A6 and A7.

- Tickets are portrait (upright) unless you pick **Landscape** next to the size; the app remembers your choice. Landscape puts the name and selling points on the left and the price on the right. Everything prints on plain A4: one A4, two A5, four A6 or eight A7 per sheet. The app turns the A4 sheet whichever way the tickets fit and says when to set the paper to landscape. Print at 100% with "background graphics" on.
- **Cutting with a guillotine**: every cut has a thin dashed line right across the sheet and a short solid black mark where it meets the edge of the paper. Line the blade up with the black marks and cut the full-length lines first. The lines run along the white border round each ticket, so a slightly-off cut never touches anything printed. A single A4 ticket needs no cutting, so it has no marks.
- **Slatwall hook tag**: a small tag for the end of a hook, laid out like the shop's Eurohook ticket: name on the orange band, logo mark, big price, barcode. Pick "Slatwall hook tag" as the size. It is 70 x 40 mm (14 to a sheet); change the width and height if your holders differ. The first selling point prints as the smaller line under the name. Tags narrower than 70 mm leave the logo off, so the name and price have the room. Names wrap to three lines so a cable keeps its length; if a name or price still won't fit at a readable size, the print page lists those tags before you print.
- **Print a whole area**: pick an area (the **Location** on each product in Syncro) and tap **Get this area ready**. Every product in stock there gets a ticket (tickets you've already edited keep your wording), sorted by size, with a Print button for each size. How each area is ticketed is guessed from its name and remembered once you change it:
  - walls, slatwall, hooks ("frot slat wall", "back wall") → hook tags;
  - "display" → A5 for computers, monitors and anything £100 or more, A6 for the rest. Set one ticket to A4 (or any size) in its editor under "Size when its display area is printed";
  - drawers, behind the counter → no tickets;
  - anything else (e.g. "Ladder rack") → you choose once.
- **Seasonal theme**: in the "Seasonal theme" card pick Christmas, Black Friday, New Year, Valentine's, Easter, summer, back to school or Halloween. Every ticket then gets a coloured band across the top with a small motif and a message ("Merry Christmas" unless you type your own), and the badges take the season's second colour. Set an **off on** date and it switches itself off after that day; choose "No theme" to turn it off sooner. The band is decoration, so on a ticket that is short of room it goes first, before any fact.
- **Deal banners**: tick a ticket, type or pick a banner (SALE, Price drop, Clearance, Bundle deal, Last chance, Black Friday deal, Christmas offer, or your own, up to 24 letters) and tap **Add banner**; **Remove banner** takes it off again. It also sits in each ticket's editor. On tickets it is a red strip above the price; on hook tags it is a red label in the logo's place or on the name band. Dark red with white text, so it passes 7:1 whatever theme is on.
- Search for a product and it gets a ticket: headline and selling points cut from the Syncro description (or the Target description when Syncro's is thin), the Syncro retail price inc VAT, and the barcode so the ticket can be scanned at the till.
- **Add-ons** (antivirus, set-up and data transfer, fitted screen protector...) are Syncro products, so the ticket always shows the till price. Each has "suggest for" words; a new ticket for a laptop or PC gets antivirus and set-up ticked for you. Change the list under "Add-ons you offer".
- Each selling point gets a small icon (chip, memory, disk, screen, Wi-Fi, plug, Windows, battery, camera, speaker, shield; a tick when nothing matches) so customers can find "screen" or "storage" at a glance.
- **Model / part code** prints small under the name. It is filled in for you when the Syncro name is the maker's code (supplier feed products), and you can type or clear it.
- **Accessories bar**: "Optional accessories: add a bag, mouse or USB stick – ask about bundle deals". On for laptops, PCs and tablets; tick or untick it per ticket, and change the wording under "Your branding". Not on A7.
- When space is short, the accessories bar goes first, then the model line and icons, before any selling point is dropped.
- Prices are re-read from Syncro when you print. If a price changes later, the ticket shows **Price changed: print again**.
- Branding: navy and orange from the shop logo (`public/brand-logo.png`; without that file the logo set in Syncro is used). Change the colours, shop name and wording under "Your branding". Two designs: **Colour block** and **Plain** (black on white, least ink).
- Easy to read, always: text contrasts with its background at least 7:1 (a colour that can't is swapped for black or white, so never white on orange or orange on white), and nothing a customer reads prints smaller than 12pt. The name and selling points grow to fill the ticket; on small tickets the last points are left off rather than shrunk. Write a point as `16GB: Memory` to get a bold fact with a smaller line under it.
- With an AI key set, **Rewrite as selling points (AI)** turns a spec list into plain-English benefits. It only uses facts already in the product details; check it before saving.
- Tickets never write to Syncro. A "was" price should only be one you really charged recently.

### Target baskets
1. In Syncro, make a PO for **Target Components**, status **Open**, add the products, and type `BASKET` in **General Notes**.
2. Within 5 minutes the notes change to `BASKET SENT` with Target's reference and any warnings (out of stock, price changed, items it couldn't match). You also get an email. Only items it is sure about go in: an item Target doesn't recognise, or one it could only find by searching, is left out and listed in the notes. To check a guess and include it, use ☰ More → Target baskets → **Show my open Target orders**, tap **Preview** next to the order and send from there.
3. Log in to Target, check the basket and place the order. Set the PO to **Ordered**.
4. A few times a day the app asks Target for the order status. When it's dispatched, **Delivery Tracking** is filled in and the date goes in the notes.
   - If the website gives your order a different number to the basket reference, add a line `Target order: 1234567` to the PO notes.
5. If something goes wrong, the notes say `BASKET FAILED` and why. Fix it, then delete the word `FAILED` (leaving `BASKET`) to try again. It never retries by itself, and it makes one basket per PO: once a basket exists, typing `BASKET` again does nothing.

The Target baskets screen shows when the app last checked for `BASKET` and anything that went wrong.

**Ordered straight on Target's website?** ☰ More → *Ordered on Target's website?* → type the order number → **Create the Syncro PO**.

---

## Setting it up on TrueNAS (one step at a time)

### 1. Get the keys ready
- **Syncro API token:** Syncro → Admin → API Tokens → New Token. Tick **Products** (view, create, edit, *edit quantities*), **Purchase Orders** (view, create, edit) and **Vendors** (view).
- **Target account code** and **XML security code** (you have these).
- **Barcode database:** start with `upcitemdb`. It's free (about 100 lookups a day) and needs no key. For more lookups, buy a barcodelookup.com or go-upc.com key and change `BARCODE_PROVIDER`.
- **AI key** for box photos: an Anthropic API key (console.anthropic.com). Each photo costs about a penny.
- **Email** (optional): your Office 365 address and password, or an app password. Office 365 only allows this when "Authenticated SMTP" is switched on for the mailbox (Microsoft 365 admin → Users → the user → Mail → Manage email apps).

### 2. Make a folder for its data
TrueNAS → **Datasets** → pick `TMstorage/Apps` → **Add Dataset** → name it `Stocktake`. Its path is `/mnt/TMstorage/Apps/Stocktake`. Then **Edit Permissions** and set the owner to user ID **1000**. The app keeps its database, log of changes and https certificate there. Each night it also saves a dated copy of the database in a `backups` folder there (the last 14 are kept).

### 3. Copy this folder onto the TrueNAS box
Put the whole repo at `/mnt/TMstorage/Apps/stocktake-src` (TrueNAS shell: `git clone <repo address> /mnt/TMstorage/Apps/stocktake-src`, or copy it over the SMB share from Windows). The app is the `stocktake` folder inside it.

### 4. Build it
TrueNAS → **System → Shell**:
```bash
cd /mnt/TMstorage/Apps/stocktake-src/stocktake
sudo docker build -t tm-stocktake:latest .
```
This takes a few minutes the first time.

**Updating later** is the same thing with a `git pull` first, then Apps → tm-stocktake → **Edit → Save** so it restarts on the new build:
```bash
cd /mnt/TMstorage/Apps/stocktake-src && sudo git pull && cd stocktake && sudo docker build -t tm-stocktake:latest .
```

### 5. Install it as an app
TrueNAS → **Apps → Discover Apps → Custom App → Install via YAML**. Paste `docker-compose.yml` and fill in:
- your Syncro token and Target codes
- `TLS_HOSTS`: the TrueNAS IP address (e.g. `192.168.1.10`)
- the dataset path from step 2 (`/mnt/TMstorage/Apps/Stocktake:/data`, already in the file). It must match exactly, capitals included
- leave `BASKET_ENABLED` and `TRACKING_ENABLED` as `"false"` for now.

Press **Install**. It loads your 3,500 Syncro products in about a minute. To watch it, open the app's **Logs**.

### 6. Phone camera
Phones only allow the camera on **https** pages. On the phone open `https://<truenas-ip>:3443`. You'll get a security warning the first time, because the certificate is the app's own. Tap *Advanced → Proceed* (Android) or *Show details → visit this website* (iPhone). Then **Share → Add to Home Screen** so it opens like an app.

The counter PC can use plain `http://<truenas-ip>:3000`. The USB scanner types into the scan box and presses Enter.

### 7. Safe first tests (before touching real stock)
Run these in TrueNAS → Apps → tm-stocktake → **Shell**, in order:

```bash
npm run check -- syncro                    # read-only: can it read products and POs?
npm run check -- quantity <id> 1           # sets ONE test product to 1 and reads it back
npm run check -- quantity <id> 0           #   ...and back again
npm run check -- target                    # read-only: Target accepts your codes?
```
For `<id>`, use a cheap product's number from its Syncro web address.

Then try the scanner on that one product: scan it, save 1, then **Undo**. Check it in Syncro.

For baskets, make a Target PO in Syncro with **one cheap item** (don't type BASKET yet), then:
```bash
npm run check -- po <poId>                 # read-only: is the item matched to the right Target code?
npm run check -- target-order <STOCKCODE>  # shows the XML it would send (nothing sent)
npm run check -- target-order <STOCKCODE> --send   # makes a 1-item BASKET on Target (not submitted)
```
Check the basket on Target's website, then delete it there. If it worked, set `BASKET_ENABLED: "true"` (Apps → Edit) and type `BASKET` on the test PO.

For dispatch tracking and the order-import form, use a past Target order number:
```bash
npm run check -- orderstatus <TargetOrderNo>
```
If it says ORDERSTATUS lists the item lines, the import form will work. Set `TRACKING_ENABLED: "true"`.

---

## Settings (environment variables)
Every setting is listed in `.env.example`. The important ones:

| Setting | What it does |
| --- | --- |
| `SUPPLIERS` | Supplier buttons and their Syncro vendor IDs: `Target:612345,TechPoint:732067,Replacebase:426311,MobileSentrix:,iParts4u:723192,Other:`. **MobileSentrix doesn't exist as a vendor in Syncro yet.** Add it (Syncro → Vendors), then put its ID after `MobileSentrix:`. iParts4u is vendor `723192`. |
| `PRICING_TIERS` | Suggested retail price = cost ex VAT × markup × VAT, rounded up to £x.99, minimum `PRICE_MIN_RETAIL`. The default tiers were fitted to your 2,104 feed products and land within about 5% of the feed's prices. If you paste the feed project's exact rules here, they'll match exactly. |
| `TARGET_FEED_FILE` | If the feed project keeps Target's product file (CSV) on the NAS, mount it and point this at it. Barcode lookups then work offline and cover every Target product. |
| `BARCODE_PROVIDER` | `upcitemdb` (free), `barcodelookup` or `goupc` (paid, needs `BARCODE_API_KEY`), or `none`. |
| `APP_PASSWORD` | Add a password if the page might be reachable from outside the shop. |

## How it fits with the Target feed import
- Products the feed creates look like this: **name = manufacturer part code**, **description = Target's description**, barcode = EAN, `notes` = "Stock at Target…". New Target products from the scanner follow the same layout, so the feed recognises them.
- The scanner **never writes `notes`** (the feed owns it). It writes the area into `physical_location` (only fills a blank one unless you say yes).
- Syncro is set to tax-inclusive prices, so retail prices are entered inc VAT. Cost is ex VAT, like Target's prices.
- Target stock codes are taken from the product's Target vendor SKU where there is one. Otherwise they're matched by part code or EAN against Target's daily stock list. If it has to guess, the PO notes say so.

## What still needs checking live
I built this away from your network, so a few things were written from the API documentation's conventions and haven't been run against the real systems. Each is covered by the tests in step 7:
- **Syncro quantity, serials, vendor SKUs and photos:** the app reads the product back after each write and tells you if a change didn't stick.
- **Syncro purchase-order writes and line items.**
- **Target ORDER and ORDERSTATUS tag names.** Target's site (and the manual) couldn't be reached from the build machine. If `target-order` shows a tag name that doesn't match the manual, it's a one-line change in `src/target.ts` (`ORDER_TAGS`).
- **Extra barcodes** (same part, other supplier) live in this app's database, because Syncro only holds one barcode per product. Syncro's own till won't recognise them, only the scanner will. Back up the data folder.

## Later (not built yet, but the code leaves room)
Check-in by scanning against an ordered PO, drop-ship baskets to a customer's address, and a live Target stock/cost button for quoting.

## Developing
```bash
npm ci
npm test          # barcode matching, count rules, undo, pricing, tickets, Target XML, basket safety, labels
npm run typecheck
DATA_DIR=./data SYNCRO_API_TOKEN=... npm run dev
```
Stack: Node 22 + TypeScript (tsx), Hono, Node's built-in SQLite, fast-xml-parser, bwip-js (labels), html5-qrcode (camera), Anthropic SDK (box photos). The Target XML request format is reused from Promo Studio (`tm-marketing`).
