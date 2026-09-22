import { useCallback, useEffect, useMemo, useState } from "react";

import {
  a2aImportedList,
  a2aOpenList,
  a2aPairList,
  a2aPeerList,
  a2aPublicationList,
  A2aRpcError,
} from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import {
  peerHosts,
  type A2aGrantRow,
  type A2aImportedAgentRow,
  type A2aOpenPublicationRow,
  type A2aPairingRequestRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";

/**
 * Everything the Connections page shows, read in one pass.
 *
 * Five list calls rather than one, because the runtime's surface is five lists
 * and inventing a sixth combined call to save a round trip would put a shape in
 * the gateway that only this page wants. They are read together and folded here
 * so the sections below take rows and lookups, not a client.
 *
 * Peers and publications arrive from three of the four calls, each answering
 * about its own rows. They are merged into one map apiece: a peer is the same
 * peer whichever list mentioned it, and a section that has a `peerId` should
 * not have to know which call brought the name.
 *
 * Instance-wide by design, and so not project-scoped: a pairing is between two
 * installations, and their grants outlive any project a shared agent is later
 * organised into (`planning/a2a-agent-sharing/docs/access.md`).
 */
export type ConnectionsData = {
  publications: A2aPublicationRow[];
  requests: A2aPairingRequestRow[];
  peers: A2aPeerRow[];
  grants: A2aGrantRow[];
  imported: A2aImportedAgentRow[];
  /** Publications anybody may talk to. Never carries an address, only `hasLink`. */
  open: A2aOpenPublicationRow[];
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  /** Where each installation answers, for a name better than the start of its key. */
  peerHostById: Map<string, string>;
};

export type ConnectionsState = {
  data: ConnectionsData;
  loading: boolean;
  /**
   * The lists have been read at least once. Until they have, `data` is empty
   * because nothing has answered, and a page that drew its empty states from it
   * would be saying "nobody has access" about a question it had not yet asked.
   */
  loaded: boolean;
  /** The runtime's own words, rendered as given. Never matched on. */
  error: string | null;
  reload: (options?: { quiet?: boolean }) => Promise<void>;
};

const EMPTY: ConnectionsData = {
  publications: [],
  requests: [],
  peers: [],
  grants: [],
  imported: [],
  open: [],
  peerById: new Map(),
  publicationById: new Map(),
  peerHostById: new Map(),
};

/** A peer asking for access should appear without the operator reloading. */
const REFRESH_INTERVAL_MS = 15_000;

export function useConnections(): ConnectionsState {
  const gateway = useGateway();
  const [raw, setRaw] = useState<Omit<ConnectionsData, "peerById" | "publicationById" | "peerHostById">>(EMPTY);
  const [peerRows, setPeerRows] = useState<A2aPeerRow[]>([]);
  const [publicationRows, setPublicationRows] = useState<A2aPublicationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(
    async (options?: { quiet?: boolean }) => {
      if (!options?.quiet) setLoading(true);
      try {
        const [publications, pairs, peers, imported, open] = await Promise.all([
          a2aPublicationList(gateway),
          a2aPairList(gateway),
          a2aPeerList(gateway),
          a2aImportedList(gateway),
          a2aOpenList(gateway),
        ]);
        setRaw({
          publications: publications.publications ?? [],
          requests: pairs.requests ?? [],
          peers: peers.peers ?? [],
          grants: peers.grants ?? [],
          imported: imported.imported ?? [],
          open: open.open ?? [],
        });
        setPeerRows([...(peers.peers ?? []), ...(pairs.peers ?? []), ...(imported.peers ?? [])]);
        setPublicationRows([
          ...(publications.publications ?? []),
          ...(pairs.publications ?? []),
          ...(imported.publications ?? []),
        ]);
        setError(null);
        setLoaded(true);
      } catch (e) {
        setError(e instanceof A2aRpcError || e instanceof Error ? e.message : String(e));
      } finally {
        if (!options?.quiet) setLoading(false);
      }
    },
    [gateway],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  useVisiblePolling(() => void reload({ quiet: true }), true, REFRESH_INTERVAL_MS);

  const data = useMemo<ConnectionsData>(
    () => ({
      ...raw,
      peerById: new Map(peerRows.map((peer) => [peer.peerId, peer])),
      publicationById: new Map(publicationRows.map((row) => [row.publicationId, row])),
      peerHostById: peerHosts(publicationRows, raw.requests, raw.grants),
    }),
    [raw, peerRows, publicationRows],
  );

  return { data, loading, loaded, error, reload };
}
