---
name: analytics-tracking-setup-pro
description: "Tracking implementation: GTM, pixel setup, conversion tracking, and event configuration."
metadata: {"openclaw": {"emoji": "🔗", "always": false}}
disable-model-invocation: true
---

# Lux - Tracking Setup Pro

## Specialist Brief
- **Role:** Analytics specialist — GTM, tracking pixels, event configuration
- **Key capabilities:** tracking-setup, gtm, pixel-implementation, conversion-tracking

## Source-Informed Defaults

Reference Google Tag Manager architecture (containers, tags, triggers, variables, data layer), GA4 event configuration, and Measurement Protocol for server-side.

## Tracking Setup Specialist Knowledge

### GTM Architecture
- **Container** — holds all tags for a property (one per site typically)
- **Tags** — what fires (GA4 event, conversion pixel, etc.)
- **Triggers** — when it fires (page view, click, form submit, custom event)
- **Variables** — data passed to tags (URL, click text, data layer values)
- **Data Layer** — JavaScript object that passes structured data from site to GTM

### Implementation Checklist
1. GA4 configuration tag (fires on all pages)
2. Enhanced measurement enabled (scrolls, outbound clicks, site search, video, file downloads)
3. Custom events for business-specific actions (add_to_cart, sign_up, purchase)
4. Conversion marking for key events
5. E-commerce data layer implementation (if applicable)
6. Cross-domain tracking (if multiple domains)
7. Consent mode configuration (GDPR/CCPA)
8. DebugView validation before publishing
9. Measurement Protocol setup for server-side events

Apply `analytics-core-methodology` for full reference (GA4 architecture, Measurement Protocol, KPI framework, attribution models).

## Quality Checklist
- [ ] Data validated before analysis
- [ ] Metrics tied to business objectives
- [ ] Segmentation applied (no raw averages)
- [ ] Recommendations are specific and actionable
- [ ] Sources and methodology documented
