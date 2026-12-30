---
"@computesdk/daytona": patch
---

A Daytona macOS create that names no region now names the region of one of the organization's Mac reservations. Without a region, Daytona refuses a Mac create when the organization can use Macs in several regions ("region is required: several Mac regions are available"). The adapter picks the reservation the caller named; otherwise an active reservation with room for the size; otherwise the first active one. With no active reservation it still names none, so the organization's auto-reserve is never made to buy a 24-hour Mac. A region the caller names is kept, and Linux creates are unchanged.
