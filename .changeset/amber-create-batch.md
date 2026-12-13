---
'@computesdk/amber': patch
---

Place creates that start together in one call to the site, `POST /api/v1/sandboxes/batch`, of up to 100 creates and 64 KiB. The site places them in one transaction. Each create still makes its own call to its host as soon as its placement is back. A create alone, a create with a volume, and every create of a site that answers the batch path with 404 or 405 go as `POST /api/v1/sandboxes`, as before. The site answers each create in its place: a create that the site refused fails alone, with the error that its own call would get. A batch that fails in any other way, or gets no answer, is never sent again, because the site may have placed some of its creates: each create fails and deletes what the site placed under its label.
