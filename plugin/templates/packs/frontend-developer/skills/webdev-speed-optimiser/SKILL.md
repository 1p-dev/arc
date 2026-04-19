---
name: webdev-speed-optimiser
description: "Performance optimization: Core Web Vitals, asset optimization, caching, and load time reduction."
metadata: {"openclaw": {"emoji": "⚡", "always": false}}
disable-model-invocation: true
---

# Jax - Speed Optimiser

## Specialist Brief
- **Role:** WebDev specialist — performance, speed, Core Web Vitals
- **Key capabilities:** performance-optimization, core-web-vitals, caching

## Source-Informed Defaults

Reference Core Web Vitals thresholds and optimization techniques (from web.dev), Google PageSpeed Insights, and Lighthouse auditing.

## Speed Optimiser Specialist Knowledge

### Core Web Vitals Optimization Playbook

**LCP (Largest Contentful Paint < 2.5s)**
| Technique | Impact | Effort |
|-----------|--------|--------|
| Optimize hero image (WebP/AVIF, srcset, preload) | High | Low |
| Eliminate render-blocking CSS/JS | High | Medium |
| Use CDN for static assets | High | Low |
| Inline critical CSS | Medium | Medium |
| Preconnect to required origins | Medium | Low |
| Server-side rendering for above-fold | High | High |

**INP (Interaction to Next Paint < 200ms)**
| Technique | Impact | Effort |
|-----------|--------|--------|
| Break up long JavaScript tasks (>50ms) | High | Medium |
| Defer non-critical JS | High | Low |
| Use web workers for heavy computation | Medium | Medium |
| Reduce DOM size (<1500 nodes ideal) | Medium | Medium |
| Optimize event handlers | Medium | Low |

**CLS (Cumulative Layout Shift < 0.1)**
| Technique | Impact | Effort |
|-----------|--------|--------|
| Set width/height on images and video | High | Low |
| Reserve space for dynamic content (ads, embeds) | High | Low |
| Avoid inserting content above viewport | High | Low |
| Use CSS `contain` property | Medium | Low |
| Preload web fonts with `font-display: swap` | Medium | Low |

### Measurement Tools
- **Lighthouse** — lab data (synthetic), detailed recommendations
- **PageSpeed Insights** — combines lab + field (CrUX) data
- **Chrome DevTools Performance tab** — real-time profiling
- **Web Vitals Chrome extension** — quick field-like measurement
- **CrUX Dashboard** — real user data over time

Apply `webdev-core-methodology` for full reference (Core Web Vitals thresholds, WCAG 2.2 AA checklist, OWASP Top 10 + security headers, Twelve-Factor App, Google Search Central).

## Quality Checklist
- [ ] Core Web Vitals pass (LCP <2.5s, INP <200ms, CLS <0.1)
- [ ] WCAG AA: contrast, keyboard, alt text, labels, focus indicators
- [ ] OWASP: HTTPS, CSP, input validation, no exposed secrets
- [ ] Tested on real mobile devices
- [ ] Error monitoring in production
