******************************
(* LineIdentityMVCC.tla       *)
(*                            *)
(* Model of the pi-better-edit line-identity kernel: the part that decides    *)
(* which line an anchor names, which line an edit mutates, which snapshots    *)
(* may be evicted, and what undo restores. Everything below the abstraction   *)
(* (hashing, pairing heuristics, diff rendering, Swift/Node I/O) is excluded. *)
(*                            *)
(* What is modelled, one state variable each:                                *)
(*   disk       - the file bytes on disk (a sequence of line contents).       *)
(*   snaps      - the content-addressed snapshot store; each live snapshot is *)
(*                a lineage sequence of [id, c] (line identity + content).    *)
(*   latest     - the snapshot mirrored for disk (0 when desynced).           *)
(*   leases     - per session, an anchor -> [lineId, snap, retired] binding.  *)
(*                Anchors are presentation spellings:                       *)
(*                <content, occurrence ordinal>, so identical lines in one    *)
(*                snapshot get distinct anchors and an ordinal shift rewrites *)
(*                an anchor's meaning (the P0 collision surface).             *)
(*   undo       - per session, the snapshot to restore plus the post-edit     *)
(*                content the restore is versioned against.                   *)
(*   nextLineId - the monotonic line-identity counter (never reset).          *)
(*   violations - ghost tags recorded when a path commits an unsafe write;    *)
(*                always empty in the fixed model.                            *)
(*                            *)
(* Modeling choices, so the state space stays checkable:                     *)
(*   - Contents is {"a","b"}: two spellings are enough for duplicate-twin and *)
(*     collision probes. MaxLines / MaxSnaps / Sessions are constants the     *)
(*     cfg pins; a small cfg is exhaustive, a larger one is a bounded sweep.  *)
(*   - Anchors are derived from content + occurrence ordinal, not from the   *)
(*     4-character spelling; injectivity within a snapshot is what matters.   *)
(*   - Edit commits are substitutions (one line's content changes, identities *)
(*     of every position survive via the working-buffer lineIds). External   *)
(*     writes are the drift source and do insert / delete / change.           *)
(*   - Per-commit pairing is identity-preserving (the implementation passes   *)
(*     descriptor.lineIds); drift materialization explores every monotone     *)
(*     content-matching pairing (PairingMode = "any") or one greedy match.    *)
(*   - Undo is modelled per session; the table is keyed by path in the store. *)
(*   - The served mirror (served_session_meta.hashes) is not modelled: no     *)
(*     invariant checked here depends on it.                                  *)
(*                            *)
(* Knobs:                                                                     *)
(*   GrantScope = "all"  : a commit re-grants a lease for every line of the   *)
(*                         new snapshot (the shipped denseServeRows path,     *)
(*                         measured at 320-410 ms per 30k-line edit, #395).   *)
(*   GrantScope = "diff" : a commit grants only the changed line's lease;     *)
(*                         unchanged lines keep their existing bindings.      *)
(*   Bug* constants flip one real defect / counterfactual into the model so  *)
(*   that each invariant is proven non-vacuous (Bug* cfgs must FAIL).         *)
(*                            *)
(* Run: scripts/check-tla.mjs                                                 *)
(* Ref: docs/spec/content-addressed-line-identity-mvcc.md (§3.1, §3.6, §7.1)  *)
(* Ref: https://github.com/Rianico/pi-better-edit/issues/395                  *)
******************************

---------- MODULE LineIdentityMVCC ----------

EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
    MaxLines,               \* bound on physical line count
    Sessions,               \* set of session ids
    MaxSnaps,               \* bound on live snapshot slots
    GrantScope,             \* "all" | "diff"
    PairingMode,            \* "greedy" | "any" (any monotone content matching)
    BugHeuristicFallback,   \* TRUE = rejected ADR-0008 canon healing
    BugVacuumIgnoresPins,   \* TRUE = vacuum evicts pinned snapshots
    BugUndoIgnoresVersion,  \* TRUE = undo restores over drifted bytes
    BugRetireOff,           \* TRUE = materialization skips lease retirement
    MaxLineIds,             \* bound on allocated line identities (state-space bound)
    AllowDrift,             \* TRUE = external writes are in Next
    AllowPartialRead,       \* TRUE = a read may serve a one-line window
    AllowStructuralDrift,   \* TRUE = external writes may insert / delete lines
    AllowEdits,             \* TRUE = Edit / EditBuggy are in Next
    AllowUndo,              \* TRUE = Undo is in Next
    AllowVacuum             \* TRUE = Vacuum is in Next

Contents == {"a", "b"}
SnapIds == 1..MaxSnaps
Anchors == {<<c, k>> : c \in Contents, k \in 1..MaxLines}

NONE == [lineId |-> 0, snap |-> 0, retired |-> FALSE]
NOUNDO == [restore |-> 0, after |-> <<>>]
FREE == [state |-> "free"]

VARIABLES disk, snaps, latest, leases, undo, nextLineId, violations

vars == <<disk, snaps, latest, leases, undo, nextLineId, violations>>

-----------------------------------------------------------------------------
(* Derived state                                                             *)
-----------------------------------------------------------------------------

Live == {i \in SnapIds : snaps[i].state = "live"}

FreeSlots == SnapIds \ Live

Lin(i) == IF snaps[i].state = "live" THEN snaps[i].lin ELSE <<>>

IdsOfLin(lin) == {lin[k].id : k \in 1..Len(lin)}
IdsOf(i) == IdsOfLin(Lin(i))
IdsSeqOfLin(lin) == [k \in 1..Len(lin) |-> lin[k].id]
IdsSeqOf(i) == IdsSeqOfLin(Lin(i))

SnapContent(i) == [k \in 1..Len(Lin(i)) |-> Lin(i)[k].c]

LatestContent == IF latest = 0 \/ snaps[latest].state = "free"
                 THEN <<>>
                 ELSE SnapContent(latest)

\* The store mirror agrees with the bytes on disk.
Synced == latest # 0 /\ snaps[latest].state = "live" /\ SnapContent(latest) = disk

\* Presentation anchor of position p: <content, occurrence ordinal among the
\* positions holding that content>. Injective over positions of one snapshot.
AnchorAt(content, p) == <<content[p], Cardinality({j \in 1..p : content[j] = content[p]})>>

AnchorPos(content, a) ==
    IF \E p \in 1..Len(content) : AnchorAt(content, p) = a
    THEN CHOOSE p \in 1..Len(content) : AnchorAt(content, p) = a
    ELSE 0

LinePos(i, lineId) ==
    IF \E p \in 1..Len(Lin(i)) : Lin(i)[p].id = lineId
    THEN CHOOSE p \in 1..Len(Lin(i)) : Lin(i)[p].id = lineId
    ELSE 0

\* The pinned set: snapshots a live lease resolves through, and undo targets.
LeasePins(i) ==
    \E u \in Sessions, a \in Anchors :
        leases[u][a].lineId # 0 /\ ~leases[u][a].retired /\ leases[u][a].snap = i

UndoPins(i) == \E u \in Sessions : undo[u].restore = i

Pinned == {i \in Live : LeasePins(i) \/ UndoPins(i)}

\* Session symmetry: nothing observable depends on which session id is which.
Perms == Permutations(Sessions)

-----------------------------------------------------------------------------
(* Lease and lineage helpers                                                 *)
-----------------------------------------------------------------------------

\* Retirement (spec §3.1.3): a lease whose line_id is absent from the lineage
\* just materialized becomes retired; it still names its served coordinate, and
\* resolution fails closed when it is consulted.
RetireAgainst(tbl, ids) ==
    [a \in Anchors |->
        IF tbl[a].lineId # 0 /\ tbl[a].lineId \notin ids /\ ~tbl[a].retired
        THEN [tbl[a] EXCEPT !.retired = TRUE]
        ELSE tbl[a]]

RetireAll(tbl, ids) == IF BugRetireOff THEN tbl ELSE RetireAgainst(tbl, ids)

\* Upsert contract: the named positions replace their anchors' leases.
GrantOver(tbl, snapId, idsSeq, content, positions) ==
    [a \in Anchors |->
        IF \E q \in positions : AnchorAt(content, q) = a
        THEN LET q == CHOOSE q0 \in positions : AnchorAt(content, q0) = a
             IN [lineId |-> idsSeq[q],
                 snap |-> snapId,
                 retired |-> FALSE]
        ELSE tbl[a]]

FreshCount(keep, n) == Cardinality({p \in 1..n : keep[p] = 0})

\* Deterministic greedy pairing: each new position takes the lowest still-available
\* old position holding the same content. The shipped engine is a content-based
\* approximation (Patience + LIS); the model fixes one deterministic monotone
\* matching so drift materialization has a single successor per state.
RECURSIVE GreedyPair(_, _, _, _)
GreedyPair(oldContent, newContent, p, lastOld) ==
    IF p > Len(newContent)
    THEN [q \in 1..Len(newContent) |-> 0]
    ELSE LET cand == {o \in (lastOld + 1)..Len(oldContent) : oldContent[o] = newContent[p]}
             found == IF cand = {} THEN 0 ELSE CHOOSE x \in cand : \A y \in cand : x <= y
             rest == GreedyPair(oldContent, newContent, p + 1,
                                IF found = 0 THEN lastOld ELSE found)
         IN [rest EXCEPT ![p] = found]

\* The pairing relation a materialization may use. "any" explores every
\* monotone content-matching matching, so soundness does not depend on the
\* pairing engine's tiebreak (Patience + LIS picks one such matching); "greedy"
\* fixes the single matching of GreedyPair for the larger eviction sweeps.
ValidKeeps(oldContent, oldLin) ==
    IF PairingMode = "greedy"
    THEN {GreedyPair(oldContent, disk, 1, 0)}
    ELSE {keep \in [1..Len(disk) -> 0..Len(oldLin)] :
             /\ \A p \in 1..Len(disk) : keep[p] # 0 => oldContent[keep[p]] = disk[p]
             /\ \A p, q \in 1..Len(disk) :
                  (p < q /\ keep[p] # 0 /\ keep[q] # 0) => keep[p] < keep[q]}

\* A new lineage for drift materialization: kept positions inherit the identity
\* of the old line they pair with; unpaired positions take fresh counter ids.
PairedLin(oldLin, newContent, keep) ==
    [p \in 1..Len(newContent) |->
        IF keep[p] > 0
        THEN [id |-> oldLin[keep[p]].id, c |-> newContent[p]]
        ELSE [id |-> nextLineId + Cardinality({q \in 1..(p - 1) : keep[q] = 0}),
              c |-> newContent[p]]]

-----------------------------------------------------------------------------
(* Actions                                                                   *)
-----------------------------------------------------------------------------

\* Adopt a live snapshot whose content already equals disk (content addressing).
MaterializeAdopt(i) ==
    /\ i \in Live
    /\ SnapContent(i) = disk
    /\ latest' = i
    /\ leases' = [u \in Sessions |-> RetireAll(leases[u], IdsOf(i))]
    /\ UNCHANGED <<disk, snaps, undo, nextLineId, violations>>

\* Create a fresh snapshot for disk by pairing against the previous lineage.
\* The pairing is the deterministic greedy matching of GreedyPair.
MaterializeCreate ==
    /\ \A i \in Live : SnapContent(i) # disk
    /\ LET oldLin == IF latest = 0 \/ snaps[latest].state = "free" THEN <<>> ELSE Lin(latest)
           oldContent == IF latest = 0 \/ snaps[latest].state = "free" THEN <<>> ELSE SnapContent(latest)
       IN \E slot \in FreeSlots :
            \E keep \in ValidKeeps(oldContent, oldLin) :
                /\ LET newLin == PairedLin(oldLin, disk, keep)
                   IN /\ nextLineId + FreshCount(keep, Len(disk)) <= MaxLineIds
                      /\ snaps' = [snaps EXCEPT ![slot] = [state |-> "live", lin |-> newLin]]
                      /\ nextLineId' = nextLineId + FreshCount(keep, Len(disk))
                      /\ latest' = slot
                      /\ leases' = [u \in Sessions |-> RetireAll(leases[u], IdsOfLin(newLin))]
                      /\ UNCHANGED <<disk, undo, violations>>

Materialize ==
    /\ ~Synced
    /\ \/ \E i \in Live : SnapContent(i) = disk /\ MaterializeAdopt(i)
       \/ MaterializeCreate
\* Serving window: the whole file or one line (partial-read probes).
WindowChoices == IF AllowPartialRead
                 THEN {1..Len(disk)} \cup {{p} : p \in 1..Len(disk)}
                 ELSE {1..Len(disk)}

Read(s) ==
    /\ Synced
    /\ \E win \in WindowChoices :
         /\ leases' = [leases EXCEPT ![s] = GrantOver(leases[s], latest, IdsSeqOf(latest), disk, win)]
         /\ UNCHANGED <<disk, snaps, latest, undo, nextLineId, violations>>

ExtChange(pos, c) ==
    /\ pos \in 1..Len(disk)
    /\ c \in Contents
    /\ c # disk[pos]
    /\ disk' = [disk EXCEPT ![pos] = c]
    /\ UNCHANGED <<snaps, latest, leases, undo, nextLineId, violations>>

ExtInsert(pos, c) ==
    /\ AllowStructuralDrift
    /\ Len(disk) < MaxLines
    /\ pos \in 1..(Len(disk) + 1)
    /\ c \in Contents
    /\ disk' = [i \in 1..(Len(disk) + 1) |->
                   IF i < pos THEN disk[i]
                   ELSE IF i = pos THEN c
                   ELSE disk[i - 1]]
    /\ UNCHANGED <<snaps, latest, leases, undo, nextLineId, violations>>

ExtDelete(pos) ==
    /\ AllowStructuralDrift
    /\ Len(disk) > 1
    /\ pos \in 1..Len(disk)
    /\ disk' = [i \in 1..(Len(disk) - 1) |->
                   IF i < pos THEN disk[i] ELSE disk[i + 1]]
    /\ UNCHANGED <<snaps, latest, leases, undo, nextLineId, violations>>

\* Commit one line's substitution at position p. Identity survives at every
\* position (workingBufferIdentities); the content-addressed snapshot is either
\* adopted or created, absent leases retire, and leases are granted per scope.
CommitAt(s, newDisk, tag, slot, created, newLin, grantPos) ==
    LET newIds == IF created THEN IdsOfLin(newLin) ELSE IdsOf(slot)
        newIdsSeq == IF created THEN IdsSeqOfLin(newLin) ELSE IdsSeqOf(slot)
        restored == [u \in Sessions |-> RetireAll(leases[u], newIds)]
    IN /\ snaps' = IF created
                   THEN [snaps EXCEPT ![slot] = [state |-> "live", lin |-> newLin]]
                   ELSE snaps
       /\ nextLineId' = nextLineId
       /\ latest' = slot
       /\ disk' = newDisk
       /\ leases' = [u \in Sessions |->
                        IF u = s
                        THEN GrantOver(restored[u], slot, newIdsSeq, newDisk, grantPos)
                        ELSE restored[u]]
       /\ undo' = [undo EXCEPT ![s] = [restore |-> latest, after |-> newDisk]]
       /\ violations' = violations \cup tag

Commit(s, p, newC, tag) ==
    LET newDisk == [i \in 1..Len(disk) |-> IF i = p THEN newC ELSE disk[i]]
        existing == {i \in Live : SnapContent(i) = newDisk}
        newLin == [i \in 1..Len(disk) |-> [id |-> Lin(latest)[i].id, c |-> newDisk[i]]]
        grantPos == IF GrantScope = "all" THEN 1..Len(newDisk) ELSE {p}
    IN IF existing = {}
       THEN \E slot \in (SnapIds \ Live) :
                CommitAt(s, newDisk, tag, slot, TRUE, newLin, grantPos)
       ELSE \E slot \in existing :
                CommitAt(s, newDisk, tag, slot, FALSE, newLin, grantPos)

\* Sound edit: target is the leased line identity, resolved in the mirrored
\* lineage. A missing, retired, or vanished lease leaves this action disabled
\* (the fail-closed intercepts of §5.3 / ADR-0018).
Edit(s, a, newC) ==
    LET lease == leases[s][a]
        p == IF Synced /\ lease.lineId # 0 THEN LinePos(latest, lease.lineId) ELSE 0
    IN /\ Synced
       /\ lease.lineId # 0
       /\ ~lease.retired
       /\ p > 0
       /\ IF p > 0 THEN newC # disk[p] ELSE FALSE
       /\ Commit(s, p, newC, {})

\* Counterfactual: the rejected ADR-0008 heuristic. When the lease cannot
\* resolve, fall back to the anchor spelling in the current content and edit
\* whichever line now holds it.
EditBuggy(s, a, newC) ==
    LET lease == leases[s][a]
        p == IF Synced THEN AnchorPos(disk, a) ELSE 0
    IN /\ BugHeuristicFallback
       /\ Synced
       /\ \/ lease.lineId = 0
          \/ lease.retired
          \/ LinePos(latest, lease.lineId) = 0
       /\ p > 0
       /\ IF p > 0 THEN newC # disk[p] ELSE FALSE
       /\ Commit(s, p, newC, {"miswrite"})

\* Undo: versioned against the post-edit content, restoring the pre-edit
\* snapshot and re-granting its leases.
Undo(s) ==
    LET r == undo[s].restore
    IN /\ Synced
       /\ r # 0
       /\ r \in Live
       /\ (BugUndoIgnoresVersion \/ disk = undo[s].after)
       /\ disk' = SnapContent(r)
       /\ latest' = r
       /\ leases' = [u \in Sessions |->
                        IF u = s
                        THEN GrantOver(RetireAll(leases[u], IdsOf(r)), r, IdsSeqOf(r), SnapContent(r), 1..Len(SnapContent(r)))
                        ELSE RetireAll(leases[u], IdsOf(r))]
       /\ undo' = [undo EXCEPT ![s] = NOUNDO]
       /\ UNCHANGED <<snaps, nextLineId>>
       /\ violations' = IF BugUndoIgnoresVersion /\ disk # undo[s].after
                        THEN violations \cup {"undoClobber"}
                        ELSE violations

\* Eviction. The real policy is oldest-first under a byte budget; for safety
\* the model lets any unpinned snapshot go, which over-approximates the sweep.
Vacuum ==
    /\ \E i \in Live :
        /\ BugVacuumIgnoresPins \/ i \notin Pinned
        /\ snaps' = [snaps EXCEPT ![i] = FREE]
        /\ latest' = IF latest = i THEN 0 ELSE latest
        /\ UNCHANGED <<disk, leases, undo, nextLineId, violations>>

Next ==
    \/ \E s \in Sessions : Read(s)
    \/ Materialize
    \/ AllowDrift /\ \E pos \in 1..Len(disk), c \in Contents : ExtChange(pos, c)
    \/ AllowDrift /\ \E pos \in 1..(Len(disk) + 1), c \in Contents : ExtInsert(pos, c)
    \/ AllowDrift /\ \E pos \in 1..Len(disk) : ExtDelete(pos)
    \/ AllowEdits /\ \E s \in Sessions, a \in Anchors, c \in Contents : Edit(s, a, c)
    \/ AllowEdits /\ \E s \in Sessions, a \in Anchors, c \in Contents : EditBuggy(s, a, c)
    \/ AllowUndo /\ \E s \in Sessions : Undo(s)
    \/ AllowVacuum /\ Vacuum

Init ==
    /\ disk = <<"a", "b">>
    /\ snaps = [i \in SnapIds |-> FREE]
    /\ latest = 0
    /\ leases = [u \in Sessions |-> [a \in Anchors |-> NONE]]
    /\ undo = [u \in Sessions |-> NOUNDO]
    /\ nextLineId = 1
    /\ violations = {}

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Invariants                                                                *)
-----------------------------------------------------------------------------

TypeInvariant ==
    /\ \A i \in Live : i \in SnapIds
    /\ \A u \in Sessions, a \in Anchors :
         IF leases[u][a].lineId # 0
         THEN leases[u][a].lineId \in 1..(nextLineId - 1)
         ELSE TRUE

\* Content addressing: no two live snapshots share a content.
ContentAddressUniqueness ==
    \A i, j \in Live : i # j => SnapContent(i) # SnapContent(j)

\* Presentation anchors are injective within a snapshot.
AnchorUniqueness ==
    \A i \in Live : \A p, q \in 1..Len(Lin(i)) :
        AnchorAt(SnapContent(i), p) = AnchorAt(SnapContent(i), q) => p = q

\* Every live lease still resolves inside the snapshot it was granted from, and
\* that snapshot is retained (never evicted while the lease is unretired).
LeasesRetainSnapshot ==
    \A u \in Sessions, a \in Anchors :
        IF leases[u][a].lineId # 0 /\ ~leases[u][a].retired
        THEN (leases[u][a].snap \in Live) /\
             (leases[u][a].lineId \in IdsOf(leases[u][a].snap))
        ELSE TRUE

\* Retirement soundness: while the store agrees with disk, no unretired lease
\* names a line absent from the mirrored lineage.
SyncedLeasesNameLiveLines ==
    IF Synced
    THEN \A u \in Sessions, a \in Anchors :
             IF leases[u][a].lineId # 0 /\ ~leases[u][a].retired
             THEN leases[u][a].lineId \in IdsOf(latest)
             ELSE TRUE
    ELSE TRUE

\* Undo restore targets are retained while recorded.
UndoTargetRetained ==
    \A u \in Sessions :
        IF undo[u].restore # 0 THEN undo[u].restore \in Live ELSE TRUE

\* Line identities are strictly below the monotonic counter and never reissued.
LineIdsMonotonic ==
    \A i \in Live : \A k \in 1..Len(Lin(i)) : Lin(i)[k].id \in 1..(nextLineId - 1)

\* No path committed an unsafe write, an undo clobber, or a miswrite.
NoViolations == violations = {}

=============================================================================
