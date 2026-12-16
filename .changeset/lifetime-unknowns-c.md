---
'@computesdk/getrollouts': patch
'@computesdk/givemeanode': patch
'@computesdk/heaven': patch
'@computesdk/inis': patch
'@computesdk/leap0': patch
'@computesdk/lelantos': patch
---

Declare real sandbox lifetimes so the router can place minimum-lifetime requests. getrollouts: 24 h maximum (1 h on the free trial), 300 s default, `extendLifetime` through the timeout endpoint, and commands no longer killed at 60 s. givemeanode: no runtime cap (`unbounded`), and commands without a timeout get the 10-minute exec maximum instead of 60 s, with longer ones run as shell jobs. heaven: Computers run until deleted (`unbounded`). inis: 24 h maximum (the continuous-live backstop; 6 h on trial accounts), and untimed commands get the 1-hour exec maximum instead of 30 s, with longer ones run as shell jobs. leap0: 8 h maximum and 5 min default; the lifetime is now sent in seconds (it was sent as minutes), and pause/resume are supported. lelantos: commands are no longer killed by the e2b SDK's 60 s default, a timed-out command returns 124 without retries, and its lifetime stays unknown.
