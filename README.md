# FIVE

**Two minds. One connection.**

A mobile-first two-player number-search game. This repository contains the first online MVP.

## Stack
- Node.js + Express
- Socket.IO for realtime rooms and match events
- Responsive HTML/CSS/JavaScript client

## Run locally
```bash
npm install
npm start
``
Open http://localhost:3000 in two browser windows or on two devices on the same network.

## Deploy
The included `render.yaml` describes a free Render web service. Connect this repository to Render and deploy the Blueprint.

## Current MVP scope
- Create a two-player room with a six-digit invite code
- Join a room from another device
- Shared lobby settings and READY flow
- Synchronized three-second countdown
- Server-validated number sequence and realtime feedback
- LIGHT, STRONG, HARD and timed INFINITY modes

## Notes
This is an early playable online foundation, not the finished FIVE release. The current number layout is automatically generated on the hand-shaped play surface. Manual placement, robust fairness scoring, production-grade reconnect handling, persistence, anti-cheat hardening, and full palm/back artwork are follow-up work.
