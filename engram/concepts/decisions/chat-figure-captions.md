---
created: 2026-05-12
updated: 2026-05-12
---
# Chat Figure Captions

The chat renderer permits `<figure>` and `<figcaption>` so skills can present images with clear captions as a single visual block.

## Pattern

Use one figure per image:

```html
<figure>
  <a href="..."><img alt="Name" src="..." /></a>
  <figcaption><strong>Name</strong> -- short caption<br /><a href="...">Source</a></figcaption>
</figure>
```

Styling is generic under `.prose figure`: image constrained and rounded, caption muted and close to its image, adjacent figures separated enough to prevent caption ambiguity.

## Fetching Style Sources

For style-gallery skills, fetch raw HTML when readability extraction drops cards. Pair name, image, and URL per anchor rather than by parallel regex arrays over the whole page, because preloads and head links can shift alignment.

## History

- 2026-05-12: Chat sanitiser and generic prose styles added; `refero-styles` became the first consumer.
