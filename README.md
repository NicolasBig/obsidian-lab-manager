# Lab manager

An Obsidian plugin to run a wet lab from a vault: where every tube is, new items from templates, orders, and a log of who changed what.

The plugin works from what Obsidian keeps in memory and opens on disk only the notes it writes, so it stays fast on a vault shared over the network.

## How items are written

Each lab item (antibody, plasmid, primer, reagent, cell stock…) is a note with a `Type` property. These properties are read by the plugin:

| Property | What it holds |
| --- | --- |
| `Type` | Kind of item: Antibody, Plasmid, Reagent… |
| `Name`, `Number` | Name and number of the item |
| `Storage` | Storage unit: freezer, fridge, liquid nitrogen tank, shelf… |
| `Level` | Shelf or rack of the unit |
| `Box` | Box on that level |
| `Position` | Place in the box: `B3`, or a number counted row by row. With no position, tubes fill the free places by `Number` |
| `Stock level` | 0 to 100 %. Under 20 %, the item is suggested for ordering. On the home page, suggestions are grouped by type: the first one shows, and its arrow lists the others |
| `Opened`, `Expiry date` | Dates. An expired item is suggested for ordering |

Any other property is shown and searched, but not needed. Bases can read the same properties.

## Get started

On a vault with no item yet, the home page explains this convention and offers **Create example templates**: an Antibody, a Plasmid and a Reagent template, an Order template and one order format. Edit them or add your own. Every template of the templates folder with a `Type` property appears in **New item**.

## Features

- The home page has a search field to locate a sample: a click on a result opens its box with the tube outlined. Below it are tiles for the storage map, new items and the Bases of the vault (add one with "+", right-click one to change its icon or remove it), then the orders and the last items created, changed or ordered. Right-click the logo to change it.
- The storage map draws each storage unit by type (−20 °C, −80 °C, fridge, fridge-freezer, liquid nitrogen, shelf, hood) with its shelves, its boxes and the number of items in each. Units can be grouped by room. A click on a box shows its grid (cryo box, cooling block, plate, or a size of your own). Drag a tube to a free place, to another box or to a shelf, or drag a whole box to another shelf. Every move can be undone.
- The search looks in the name, number, tags and storage properties of each item. Typing `#` suggests tags. Ticked results stay listed under the map after Clear or another search, so a new product can be found first and then dragged to its place; **Unselect all** empties the list.
- **New item from template** opens a form built from the template's properties, with the values already used in the vault as suggestions and the next free number.
- **Import a table (CSV or Excel)**, offered by New item and by its own command, creates one note per row. See below.
- **Store the active note** opens a form for `Storage`, `Level`, `Box` and `Position`.
- **Archive item** moves a used-up item to the archive folder instead of deleting it; **Restore from archive** brings it back.

## Import a table

Pick the type of item, then a `.csv` or `.xlsx` file. The CSV separator (`;`, `,` or tab) is found on its own; for Excel, the first sheet is read. The window shows the file as a spreadsheet: the headers and the first rows, which scroll sideways. A click on a header lists the properties of the template; the one picked shows under the header. The same menu can add a new property, or write the column as a line in the note body under "Imported data". When the template has both a `Forward sequence` and a `Reverse sequence`, a single column of sequences can go to either one, depending on how the name ends (`_F`, `.Fw` or `-FOR` for forward; `_R`, `.Rev` or `-RV` for reverse). Names that end in neither go to `Forward sequence`, and the notice lists them. Only the linked columns are imported. Columns with the same name as a property are linked in advance, and the links chosen for a type are proposed again at the next import.

Each row becomes a note of that type, in the folder where most notes of the type already are, with the next free numbers and the body of the template. A row whose name is already a note of that type is left out and reported, and no note is overwritten.

## Orders

**New reference** and **Reorder an item** make one note per order in the orders folder, with `Product`, `Status` (Requested, then Sent once ticked), `Created` and `authors`. The other fields come from the order template: a template whose name contains "order", or the one chosen in the settings. With no template, the fields are Vendor, Reference, Quantity, Price and Link. `Price` × `Quantity` gives the total.

The requests are copied as a table to paste into a spreadsheet. Their layout comes from the format notes in `Order formats`, a folder inside the templates folder (another folder can be set in the settings). When there are several, a menu picks one. With no format note, the table has one column per field.

A format note is written as a Markdown table. Each line is a row, `|` separates the cells, and the `---` line is skipped. A line with `{{order.…}}` is repeated for every order. The other lines come once.

```
| Product | Vendor | Quantity | Unit price | Total |
| --- | --- | --- | --- | --- |
| {{order.Product}} | {{order.Vendor}} | {{order.Quantity}} | {{order.Price:number}} | {{order.Total:number}} |
```

| Placeholder | Value |
| --- | --- |
| `{{order.X}}` | Property X of the order. `{{order.Total}}` is Price × Quantity |
| `{{all.X}}` | The values of X across the copied orders, once each |
| `{{today}}`, `{{name}}`, `{{email}}`, `{{phone}}`, `{{service}}` | Today's date, and the values of the settings |

| Filter | Example |
| --- | --- |
| `:number` | `35.15` |
| `:comma` | `35,15` |
| `:date` | `26/11/2026` |
| `:yesno` | `Yes` or `No` from true or false |

## Activity log

Each creation, change, move, rename or deletion made from your Obsidian is written to a note per month in the activity log folder, tagged `lab-memory`. A line gives the date, the time, who, a link to the note and what changed, such as `Position: I5 → I6`. The name comes from the configuration folder (`.obsidian-Jane` gives Jane), else from the computer's user. Notes changed together make one entry with the notes listed below it.

To bring back the log of an offline copy of the vault, run **Merge activity log notes from another vault…** and pick its notes. Entries join the month of their own date and are never doubled.

## Settings

The settings hold your name, e-mail, phone and team, which go into new items and order formats. They also set each folder the plugin uses (orders, archive, tile icons, order formats, templates, activity log), the order template, the logo and the tile order. The container of each box (cryo box, cooling block, plate) is chosen in the storage map.

Settings are saved per person, so do not copy someone else's `data.json`.

## Install with BRAT

1. In Obsidian, install the community plugin **BRAT**.
2. Run the command "BRAT: Add a beta plugin for testing" and paste the address of this repository.
3. Enable **Lab manager** in the community plugins.

BRAT then offers new versions on its own.

## Install by hand

Copy `main.js`, `manifest.json` and `styles.css` from the latest release into `<vault>/<configuration folder>/plugins/lab-manager/`, then enable the plugin.

## Release a new version

Change `version` in `manifest.json`, commit, then create a GitHub release whose tag is exactly that number (no "v"), with `main.js`, `manifest.json` and `styles.css` attached.

## License

MIT. Some ideas come from [Xook](https://github.com/HIUWAHWONG/Xook) (MIT, © 2026 Xiaohua Huang). The code was rewritten, not copied.
