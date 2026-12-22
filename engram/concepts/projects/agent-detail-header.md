---
created: 2026-03-11
updated: 2026-03-11
---

# Agent Detail Header Layout

2-column layout: avatar left, details right. Avatar is 136px square (`w-[136px] h-[136px]`), sized to align bottom with the model/security pills row.

## Key components (`ui/src/pages/AgentDetail.tsx`)

- **AvatarEditable**: `size` prop ("md" 64px | "lg" 136px), click-to-upload with webp conversion, hover overlay
- **EditableName**: inline-editable h1 with pencil icon
- **ModelLabel**: bordered pill showing current model with clear button
- **SecurityGroupLabel**: custom popover dropdown replacing native `<select>`, with Shield icon, checkmark indicators, and inline "New group" creation flow (outside-click-to-close via useRef)

## Layout

Right column stacks: name + default badge -> description -> capability tags -> model pill + security group pill.

## History
- 2026-03-11: 2-column header layout with avatar, model pill, security group dropdown
