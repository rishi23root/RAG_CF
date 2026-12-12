# Demo corpus

Sample documents for the shared demo account. `pnpm seed:demo` uploads them so that a visitor can ask questions straight away.

All content is made up. The organisation is "Example Manufacturing Ltd.", the device is invented, and no real company, person or product appears. The files were written for this project and are released under CC0 (no rights reserved), so they can be reused freely.

## Files

- `annual-operations-report.md`: a table-heavy annual report with revenue, headcount, incidents, energy, budget and supplier tables.
- `equipment-user-manual.md`: a manual for an invented laboratory mixer, with a troubleshooting table.
- `travel-policy-v1.md` and `travel-policy-v2.md`: two versions of one travel policy. Version 2 changes the meal allowance, the booking rule and adds a section, so a question shows which version answers.
- `manifest.json`: which files the seed uploads, and in what order. `upload` is the name a document is uploaded under; `versions` are the corpus files in version order.

## How the seed uses it

The seed reads `manifest.json` (validated with zod) and checks the demo account for each entry. A missing document is uploaded at its first version and each later version is uploaded as a replacement. A document that already has every version is left alone, so running the seed again adds nothing.
