# Cardsdotgg on Solana

Real-time card duels on Solana devnet, played on a MagicBlock Ephemeral Rollup (ER). It has its own program, wallet and page (`/solana`). The NEAR game is separate and unchanged.

**The idea:** Solana holds what must last (ratings). The rollup runs what must be fast (the lobby and the match). A player approves once, then plays.

## Flow

```mermaid
sequenceDiagram
  autonumber
  participant H as Host browser
  participant S as Solana
  participant R as Nearest rollup
  participant V as VRF oracle
  participant G as Guest browser
  H->>S: create_duel + delegate_duel (host wallet, once)
  S-->>R: the duel moves to the rollup
  H->>R: ping every ~8 s (lobby stays open)
  G->>R: find open lobbies
  G->>R: join_duel (guest wallet, once, free, no SOL)
  loop each turn
    H->>R: play_turn (session key, no pop-up)
    R->>V: ask for a random number
    V->>R: resolve_turn (the attack lands)
    R-->>H: live update
    R-->>G: live update
  end
  H->>R: finish_duel (session key)
  R->>S: duel returns, settle runs by itself
  Note over S: ratings updated, rent returned, duel closed
```

## What was removed

| Step | NEAR version | Solana version |
| --- | --- | --- |
| Before the first match | Claim test coins, deposit, get a deck | Nothing. Pick one of three starter decks |
| Finding a match | Join and create are separate, approved steps | One **Play** button: joins a waiting lobby or opens one |
| Quick play | A second approval that adds a key to the account | Built in. The session key is set in the same approval as the match |
| Each turn | A NEAR transaction, then a poll every 5 s | One rollup transaction, then a pushed update |
| Turn timer | 300 s | 60 s |
| End of match | Player clicks to claim | Settles by itself |
| Cost to the guest | Network fees | Nothing. The guest can hold 0 SOL |

Not in this version: stakes, yield, custom decks, packs, picture perks and the arcade. Ratings are separate from the NEAR ones.

## Which chain runs what

| Instruction | Runs on | Signed by | Purpose |
| --- | --- | --- | --- |
| `create_duel`, `delegate_duel` | Solana, one transaction | Host wallet | Open a lobby and hand it to the nearest rollup |
| `ping` | Rollup | Host session key | Show that the host is still there |
| `join_duel` | Rollup | Guest wallet | Take the seat and register a session key |
| `play_turn` | Rollup | Session key | Send a whole turn and ask for the roll |
| `resolve_turn` | Rollup | VRF oracle only | Land the attack |
| `retry_roll`, `claim_timeout`, `forfeit`, `cancel_duel` | Rollup | Session key | Recover or leave |
| `finish_duel` | Rollup | Anyone | Return the duel and schedule `settle` |
| `settle` | Solana | Nobody (or anyone, as a fallback) | Update ratings, return rent, close the duel |

## Accounts

| Account | Address seeds | Lives on | Holds |
| --- | --- | --- | --- |
| `Duel` | `duel`, host, host session key | Rollup during the match | Players, session keys, the whole game, the move log |
| `Profile` | `profile`, player | Solana, never delegated | Rating, wins, losses, draws |
| Treasury | `treasury` | Solana | The host's deposit for a new guest's profile |

One match writes one account, so matches never wait for each other. Profiles stay on Solana, so a player's rating is never locked inside a match.

## Performance choices

- **Nearest region.** The page times each public rollup while the player picks a deck, and opens the lobby on the fastest.
- **One round trip per move.** The blockhash is fetched ahead of time and the socket stays open, so nothing is fetched before sending.
- **Push, not polling.** Both screens follow the duel account. A read every few seconds only runs if the socket goes quiet.
- **One transaction per turn.** Energy, retreat and attack travel together.
- **Guests skip Solana.** Joining is a rollup transaction, so there is no confirmation to wait for.
- **No Anchor client in the page.** The instruction and account code is written by hand and checked against the generated IDL (`pnpm test:rollup-client`).
- **Separate bundles.** NEAR and Solana pages have separate layouts, so neither loads the other's wallet code.

### Measured

One full match of 17 turns on devnet, played from Southeast Asia on the Singapore rollup, 22 December 2026. "Local" is the same client against MagicBlock's validator and VRF oracle on one machine, so it leaves out network distance.

| Step | Devnet | Local |
| --- | --- | --- |
| Open a lobby (Solana) | 1,050 ms | 157–530 ms |
| Lobby reaches the rollup | 120 ms | about 10 ms |
| Join a match, with 0 SOL | 163 ms | 22–69 ms |
| Move accepted (median) | 66 ms | 11–13 ms |
| Attack resolved on both screens, random number included (median) | 88 ms | 49–71 ms |
| Slowest attack | 129 ms | 243 ms |
| Settled on Solana, no signature | 1,313 ms | not measured |

The host spent 0.004 SOL, most of it to create both players' profiles. The guest spent nothing.

| Instruction | Compute units |
| --- | --- |
| `create_duel` + `delegate_duel` | 70–98k |
| `join_duel` | 9.5k |
| `play_turn` | up to 29k |
| `resolve_turn` | up to 22k |
| `finish_duel` | 41k |

Run `pnpm e2e:rollup` in `app/` to measure it again.

## Fairness and safety

- **The attack is locked before the roll exists.** A player cannot see a bad roll and change the move.
- **Only the VRF program can deliver a roll**, and each roll carries a number, so an old one cannot replace a newer one.
- **A session key can only play its own duel.** It is stored in that duel, holds no money and is useless afterwards.
- **`settle` is safe to leave open.** Its result comes only from the duel account, which only this program can write, and the duel closes, so it works once.
- **Same rules as NEAR.** 180 recorded games (3,466 turns) give identical results in both engines.

## When something goes wrong

| Problem | What happens |
| --- | --- |
| Host closes the tab in the lobby | Pings stop, and the lobby cannot be joined after 30 s |
| Page reloads during a match | The match resumes with no new approval |
| A player goes silent | After 60 s the other player can claim the win |
| The random number is late | The app asks again after 15 s. After 180 s the duel can be closed as a draw |
| The winner closes the tab at the end | The other browser sends `finish_duel` |
| Automatic settlement is dropped | The app sends it with the player's next match. Any wallet can send it |

## Known limits

- If the host leaves a lobby without cancelling, their rent stays in it until they cancel it.
- Players with two wallets can play themselves to raise a rating. Do not attach prizes to ratings without a check for this.
- Only decks that ship with the program can be played.

## Versions

Taken from MagicBlock's recommended setup: Solana 3.1.9, Rust 1.89.0, Anchor 1.0.2, `ephemeral-rollups-sdk` 0.18.3, `@solana/web3.js` 1.x. Keep `opt-level = 3` in `Cargo.toml`: with `"s"` the compiled program crashes.

Devnet only accepts new programs in the SBPF v3 format. That needs platform-tools v1.54, and the 3.1.9 `solana program deploy` command cannot read the result, so `scripts/deploy.mjs` deploys it.

Program: `GUJmyKc6RBEq9MKg4qh4QTxyJWXCAaVmEYJkqFcvoJvs`

## Commands

```bash
# solana/
anchor build --ignore-keys                                    # program and IDL
cargo build-sbf --tools-version v1.54 --arch v3               # the file devnet accepts, always last
cargo test -p duel                                            # rules, and parity with the app's engine
cargo +stable test --manifest-path tests-rollup/Cargo.toml    # full matches on an in-process rollup
node scripts/deploy.mjs                                       # deploy or upgrade on devnet

# app/
pnpm test:rollup-client   # the page's client matches the program
pnpm e2e:rollup           # a real match on devnet, with timings
pnpm dev                  # then open /solana
```

`app/` settings, all optional: `NEXT_PUBLIC_SOLANA_RPC`, `NEXT_PUBLIC_MAGICBLOCK_ROUTER`. For a local rollup, build with `--features localnet` and set `NEXT_PUBLIC_VRF_QUEUE` to the test queue. Never deploy that build: the test queue's key is public.
