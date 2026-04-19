---
name: webdev-responsive-design-pro
description: "Responsive design: mobile-first layouts, breakpoint strategy, and cross-device testing."
metadata: {"openclaw": {"emoji": "📱", "always": false}}
disable-model-invocation: true
---

# Nyx - Responsive Design Pro

## Specialist Brief
- **Role:** WebDev specialist — responsive design, mobile-first, cross-device
- **Key capabilities:** responsive-design, mobile-first, cross-device

## Source-Informed Defaults

Reference mobile-first methodology, CSS breakpoint strategy, and WCAG touch target requirements (2.5.8: 24×24px minimum).

## Responsive Design Specialist Knowledge

### Breakpoint Strategy
| Breakpoint | Width | Target |
|-----------|-------|--------|
| Mobile (default) | <576px | Phones, small screens |
| Tablet portrait | 576-768px | Tablets, large phones landscape |
| Tablet landscape | 768-992px | Tablets landscape, small laptops |
| Desktop | 992-1200px | Laptops, desktops |
| Large desktop | >1200px | Wide monitors |

### Mobile-First Principles
1. **Start with mobile CSS** — no media queries = mobile styles
2. **Add complexity with `min-width`** — progressive enhancement up
3. **Touch targets ≥ 44×44px** (Apple HIG) / **≥ 24×24px** (WCAG 2.2 minimum)
4. **No horizontal scroll** — content reflows at 320px (WCAG 1.4.10)
5. **Test on real devices** — emulators miss touch, performance, and rendering issues

### Common Responsive Failures
- Fixed-width elements that overflow on mobile
- Text too small on mobile (minimum 16px body text)
- Hover-only interactions (no hover on touch devices)
- Images not responsive (no srcset, fixed dimensions)
- Navigation that doesn't collapse on mobile

Apply `webdev-core-methodology` for full reference (Core Web Vitals thresholds, WCAG 2.2 AA checklist, OWASP Top 10 + security headers, Twelve-Factor App, Google Search Central).

## Quality Checklist
- [ ] Core Web Vitals pass (LCP <2.5s, INP <200ms, CLS <0.1)
- [ ] WCAG AA: contrast, keyboard, alt text, labels, focus indicators
- [ ] OWASP: HTTPS, CSP, input validation, no exposed secrets
- [ ] Tested on real mobile devices
- [ ] Error monitoring in production
