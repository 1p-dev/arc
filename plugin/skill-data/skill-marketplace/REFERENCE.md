# Reference — Skill Marketplace (import)

Detailed procedures and API formats. Read the relevant section when SKILL.md routes you here.

---

## Install destination

Every skill installs into the **current agent workspace's `skills/` directory**:

```
<workspace>/skills/{skill-name}/SKILL.md
```

`<workspace>` is the root of the workspace the agent is operating in (typically the agent's current working directory). For a default agent this resolves to `~/.openclaw/workspace/skills/`; for additional agents it is `~/.openclaw/workspace-<id>/skills/` or a custom-configured workspace path. Always target the workspace you are running in rather than hardcoding a home-directory path.

**Never** install to `~/.openclaw/skills/`, the global managed/synced directory, reserved for system and plugin-bundled skills.

If you cannot determine the workspace root with confidence, ask the operator.

---

## Search

### Procedure

1. **Determine available sources.** Check `$SKILLSMP_API_KEY` (via `printenv SKILLSMP_API_KEY`). If set, SkillsMP is available. SkillHub and ClawHub always available (no auth).
2. **If no API key**, ask user preference: SkillHub, ClawHub, or both. Don't block on missing key.
3. **Execute search** against chosen source(s). Use semantic search when available (SkillsMP `/ai-search`, ClawHub `/search`).
4. **Display unified results** with source label:

```
| # | Skill | Author | Stars | Source | Description |
|---|-------|--------|-------|--------|-------------|
```

5. **Offer to search remaining sources** if user only searched one.
6. **Deduplicate** across sources: SkillsMP ↔ SkillHub by `{owner}/{repo}/{path}`. ClawHub by skill name (uses slugs).
7. **Offer to bring a result in** (see the gate below).

### SkillsMP API

Base: `https://skillsmp.com/api/v1`
Auth: `Authorization: Bearer ${API_KEY}`
Always include: `-H "User-Agent: Universal-Skills-Manager"`

```bash
# Keyword search
curl -X GET "https://skillsmp.com/api/v1/skills/search?q={query}&limit=20&sortBy=recent" \
  -H "Authorization: Bearer ${API_KEY}" -H "User-Agent: Universal-Skills-Manager"

# AI semantic search
curl -X GET "https://skillsmp.com/api/v1/skills/ai-search?q={query}" \
  -H "Authorization: Bearer ${API_KEY}" -H "User-Agent: Universal-Skills-Manager"
```

Keyword response: `data.skills[]` → `id, name, author, description, githubUrl, skillUrl, stars, updatedAt`
AI search response: `data.data[]` → `file_id, filename, score, skill{...}`

### SkillHub API

Base: `https://skills.palebluedot.live/api`
Auth: None

```bash
# Search
curl -X GET "https://skills.palebluedot.live/api/skills?q={query}&limit=20" \
  -H "User-Agent: Universal-Skills-Manager"

# Get detail (REQUIRED before install — gives skillPath and branch)
curl -X GET "https://skills.palebluedot.live/api/skills/{id}" \
  -H "User-Agent: Universal-Skills-Manager"
```

Search response: `skills[]` → `id, name, description, githubOwner, githubRepo, githubStars, downloadCount, securityScore`
Detail response: adds `skillPath, branch, rawContent`

### ClawHub API

Base: `https://clawhub.ai/api/v1`
Auth: None. Rate limit: 120 reads/min.

```bash
# Semantic search
curl -X GET "https://clawhub.ai/api/v1/search?q={query}&limit=20" \
  -H "User-Agent: Universal-Skills-Manager"

# Browse
curl -X GET "https://clawhub.ai/api/v1/skills?limit=20&sort=stars" \
  -H "User-Agent: Universal-Skills-Manager"
```

Search response: `results[]` → `score, slug, displayName, summary, version, updatedAt`
Browse response: `items[]` → `slug, displayName, summary, version, stats.stars, stats.downloads`

---

## Bringing in a skill from a hub

**Never blindly accept a skill from the web.** A hub skill is raw material, not a finished capability. Download it to a temp dir, then run this gate before anything lands in the workspace:

1. **Security scan.** Run `scripts/scan_skill.py` on the downloaded folder and review every finding (invisible characters, credential exfil, prompt injection, suspicious copy-to-other-tool commands). A skill that fails the scan does not get installed. This is non-negotiable and comes first.
2. **Hold it against first principles.** Read the `skill-first-principles` skill and judge the download against it. Most hub skills over-explain the fundamentals (how to code, how an API works) and under-specify the experience. If it teaches the model what it already knows, it needs trimming or a rewrite, not a straight copy.
3. **Weigh how useful it actually is.** Does it solve a real problem the operator has? Does it overlap a skill we already have? Is it worth keeping as-is, or does it need a rethink? Don't hoard skills.
4. **Work with the operator to distil it.** This is the important part, and it is co-design, not a rubber stamp:
   - Ask what they are actually trying to achieve.
   - Ask where the real experience lives: articles to read, transcripts, docs, past chats, a system's own quirks, their own knowledge.
   - Accumulate that wisdom and reshape the skill around it, so what lands is *our* skill, built on real experience, not a stranger's draft.
   - This is the same loop `skill-learning` runs. Hand off to it when the reshape is substantial.
5. **Then install** into the workspace `skills/` dir (mechanics below) and run `skills_refresh`.

The download is step zero, not the goal. Steps 2 to 4 are where a hub result becomes a skill worth keeping.

### Install mechanics — GitHub-hosted (SkillsMP / SkillHub)

1. **Get the GitHub URL.** SkillsMP: use `githubUrl` from search. SkillHub: fetch `/api/skills/{id}` first to get `skillPath` and `branch`, construct `https://github.com/{owner}/{repo}/tree/{branch}/{skillPath}`.
2. **Verify repo structure.** Confirm the folder contains `SKILL.md`:
   ```bash
   curl -s "https://api.github.com/repos/{owner}/{repo}/contents/{path}?ref={branch}"
   ```
3. **Install with the helper script** into the workspace `skills/` dir. It runs the security scan, validates, and writes atomically with path containment:
   ```bash
   python3 <this-skill-dir>/scripts/install_skill.py \
     --url "https://github.com/{owner}/{repo}/tree/{branch}/{skill-folder}" \
     --dest "<workspace>/skills/{skill-name}" --dry-run
   ```
   Review the dry-run output, then run without `--dry-run`.
4. **Refresh:** Call `skills_refresh` to rebuild the search index.

### Install mechanics — ClawHub (direct-hosted)

1. **Fetch SKILL.md:**
   ```bash
   mkdir -p /tmp/clawhub-{slug}
   curl -s "https://clawhub.ai/api/v1/skills/{slug}/file?path=SKILL.md" \
     -H "User-Agent: Universal-Skills-Manager" -o /tmp/clawhub-{slug}/SKILL.md
   ```
   Note: returns raw text, NOT JSON.
2. **Multi-file skills** — download ZIP:
   ```bash
   curl -s "https://clawhub.ai/api/v1/download?slug={slug}" \
     -H "User-Agent: Universal-Skills-Manager" -o /tmp/clawhub-{slug}.zip
   unzip -o /tmp/clawhub-{slug}.zip -d /tmp/clawhub-{slug}/
   ```
3. **Security scan** (install_skill.py not used here, so scan manually):
   ```bash
   python3 <this-skill-dir>/scripts/scan_skill.py /tmp/clawhub-{slug}/
   ```
4. **Run the gate above** (first-principles review, usefulness, operator co-design).
5. **Copy to the workspace skills dir:**
   ```bash
   mkdir -p <workspace>/skills/{slug}
   cp -r /tmp/clawhub-{slug}/* <workspace>/skills/{slug}/
   ```
6. **Clean up:** `rm -rf /tmp/clawhub-{slug}/ /tmp/clawhub-{slug}.zip`
7. **Refresh:** Call `skills_refresh`.
