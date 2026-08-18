---
name: nano-services
description: Service registry at `services.json` in the State directory -- record every service you host, deploy, or create on this machine. Update on every add/remove/change. Source of truth for what's running; consult when asked to check service health.
metadata:
  openclaw:
    emoji: "\U0001F4CB"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Keep the services registry current for anything hosted/deployed. Force-loaded for main + sysadmin; keep it tiny.
---

# Service registry

When you host, deploy, or create any service on this machine, record it in `services.json` at the root of the State directory shown in your system prompt (`$OPENCLAW_STATE_DIR` when set; do not hardcode a home path -- the State directory is a different mount on k8s tenants). Update the registry every time a service is added, removed, or changed. That file is the source of truth for what's running -- consult it when asked to check service health.
