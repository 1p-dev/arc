# Tool payload memory amplification

Large gateway bursts come from read, download and representation-conversion paths, not model-bounded writes. Buffer-to-base64-to-Buffer-to-text chains consume multiples of source size in `external` and `arrayBuffers`, outside V8 old-space, so heap limits do not prevent container OOM.

Workspace media staging now uses a validated kernel copy. Oversized reads return a reference, digest and preview, and oversized tool-call inputs persist by reference. Core read, image, PDF, serving, avatar, exec-output and RPC-download paths still need the shared bound. Gateway-only deployment does not update plugin-owned workspace tools, so live verification must deploy the owning component. Measurements and the 512 MB dev-host proof are in an internal note.
