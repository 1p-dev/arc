> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Catalogue news for every change until the release (operator, 2026-09-25)

**Superseded on 2026-09-26** by an internal note: the news is for customers, with platform changes in the release notes.

The operator's words: "all the news of all the changes in all of this session need to be placed in the news, until i tell you we've tagged and released this proeprly to customers".

Until the operator says the release is tagged and out to customers:
- **Every landing gets news.** Any landing that changes what an operator sees, does or pays gets a catalogue news item (`runtime/src/catalog/models/index.jsonc`, `news`).
- **Code-only landings too.** They take a news-only revision bump.
- **Group the items.** Until the next publish, extend the unpublished `news` item rather than starting a new one (only a published item is fixed), and group changes into one item per landing batch. The history keeps 20 items (raised from 10 on 2026-09-25; v0.3.256 doesn't fetch the catalogue, so only our own instances read it), so nothing is trimmed before the release, when every item since the catalogue's start shows at once.
- **Published news is fixed.** A published item can't be edited or dropped; the publish gate refuses both. Mistakes in one are corrected in a later item, not by editing.

## Current retrieval

- an internal note
