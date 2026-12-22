# Cardsdotgg on Solana

Real-time card duels on Solana devnet, played on a MagicBlock Ephemeral Rollup (ER). It has its own program, wallet and pages. The NEAR game is separate.

**Pages:** the same screens and steps as the NEAR game, under `/solana`: menu and practice, `play`, `arena` (friends), `arcade`, `packs`, `market`, `collection`, `deposit` (get coins), `decks`, `decks/build`, `withdraw` (cash out) and `leaderboard`. The wallet is asked for on the first screen that needs one.

**Shared screens:** `app/lib/game/chain.tsx` lists what those screens need from a blockchain. `components/near/NearChain.tsx` and `components/solana/SolanaChain.tsx` each provide it.

**The idea:** Solana holds what must last (ratings, cards, tickets, decks and coins). The rollup runs what must be fast (the lobby and the match). A player approves once, then plays.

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
| Before the first match | Claim test coins, deposit, get a deck | Nothing. Pick one of three starter decks, or change its cards |
| Finding a match | Join and create are separate, approved steps | One button: joins a waiting lobby or opens one |
| Quick play | A second approval that adds a key to the account | Built in. The session key is set in the same approval as the match |
| Each turn | A NEAR transaction, then a poll every 5 s | One rollup transaction, then a pushed update |
| Turn timer | 300 s | 60 s |
| End of match | Player clicks to claim | Settles by itself |
| Cost to the guest | Network fees | Nothing. The guest can hold 0 SOL |

Ratings, cards and tickets are separate from the NEAR ones. Not in this version:

- **Bets and swaps.** Matches change ratings only. Yield decks earn, but their rewards are not staked in matches.
- **A second coin.** NEAR takes tUSD and tNEAR. Here there is only tUSD.
- **Buying graded cards in the app.** The market links to the seller's page.

## Cards, tickets and packs

The same rules as NEAR. Each arcade play gives a Pack Ticket, up to 3 per UTC day. A pack holds 5 pictures (2 common, 2 uncommon, 1 rare) and 1 creature. Unlocked rare pictures add 5% HP and uncommon ones 2%, once per deck.

`open_pack` spends the ticket and asks the VRF oracle for a random number. The oracle then calls `fill_pack`, usually a second or two later. If it never does, `retry_pack` asks again after 15 s without another ticket.

A lobby or join copies the player's saved deck into the duel, so changing a deck never affects a match in progress. A friend challenge is a lobby that only one address can join.

## Yield decks

Put test coins in, get a deck that earns, cash out at any time. The limits are the same as on NEAR: 1,000 free tUSD per wallet every 24 hours, at least 10 tUSD in a deck, up to 5 decks, and no rate above 50% a year.

1. **Coins.** `claim_coins` mints tUSD, a normal SPL token that only this program can mint.
2. **Deposit.** `open_yield_deck` moves tUSD into the vault's pot and notes the deck type.
3. **Earn.** Rewards are simple interest at the type's rate, counted by the second. A rate change only affects the time after it.
4. **Collect or cash out.** `collect_yield` pays the rewards to the wallet. `cash_out` returns the deposit too, and the rent.

**Where the rates come from.** `app/scripts/yield.ts` (the keeper) reads one [Meteora](https://www.meteora.ag) DLMM pool per deck type from its mainnet API and writes the rate to devnet.

| Deck | Meteora pool | Read on 22 December 2026 |
| --- | --- | --- |
| Guardian | [USDC-USDT](https://app.meteora.ag/dlmm/ARwi1S4DaiTG5DX7S4M4ZsrXqpMD1MrTmbu9ue2tpmEq) | 1.70% |
| Balanced | [SOL-USDC](https://app.meteora.ag/dlmm/BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh) | 34.21% |
| Degen | [HYPE-SOL](https://app.meteora.ag/dlmm/81GpCm4d13y8TozYtThabuSCLQN2o3bbrvDogXFPn8sA) | 68.22%, capped at 50% |

- **Method:** last 24 hours of fees x 365 / TVL. It is the whole pool's rate, not what one position earned, and it ignores impermanent loss. Meteora's own `apr` field is the rate for a single day.
- **Only the rate is real.** Deposits stay in this program and are not put into Meteora. Rewards are test tUSD from a reserve the owner fills.
- **Not a live feed.** Rates change when someone runs `pnpm yield:rates`. Between runs, decks keep earning at the last rate.
- **Bad readings.** The keeper refuses a reply for the wrong pool or tokens, a blacklisted pool, or one under $50,000. The program moves each rate by at most 2 points per update, unless the owner forces it.
- **Deposits are kept apart from rewards.** If the reserve runs dry, rewards stop but deposits can still be cashed out.

## Match bets

As on NEAR, a match can carry a small bet paid from yield, never from the deposit. Each player stakes 0.1% of their own deposit. The winner gets the other stake less 5%, which goes back to the reserve. If either player has no deck of that type that has earned enough, the match is just for rank.

1. **Host.** `host_bet` locks the stake on Solana in the same transaction that opens the lobby, so it is still one approval.
2. **Guest.** `guest_bet` locks the guest's stake on Solana, then `join_duel` on the rollup reads it from there. That is two approvals, and the first one costs a network fee. A guest without SOL plays for rank.
3. **Play.** Coins never go to the rollup. The match only carries the two amounts.
4. **Settle.** `settle` moves the stakes in the same step that updates the ratings. A draw, a cancelled lobby or a match for rank gives each stake back.

- **Leaving early does not help.** A locked stake blocks `cash_out`, and `release_bet` only returns it once the match is gone or 6 hours have passed. The longest match possible ends before that: 1 hour to join, then 64 turns of at most 4 minutes.
- **A missed seat.** If someone else joins first, the guest's stake stays locked until that match ends. The app then takes it back with the next bet, collect or cash out.
- **First bets.** A deck at 50% a year earns its stake in about 18 hours, at 1.7% in about 3 weeks. For a demo, the owner can add coins from the reserve with `pnpm yield:seed`.

## White Flare: real cards as NFTs

All 23 physical cards are minted on Solana, including the ones already pulled on NEAR testnet. **The Solana NFT is the claim to the physical card.** A NEAR testnet token for the same card no longer is. The NEAR season is a separate contract and keeps running until its owner closes it.

Each card is one [Metaplex Core](https://www.metaplex.com/docs/smart-contracts/core) NFT, so it shows up in wallets and can be sent or sold like any other.

1. **Setup, once.** `start_season` creates the NFT collection and `mint_card` mints each card into the season's vault. Only the wallet that can upgrade the program may do this. A card's address comes from its number, so it can never be minted twice, not even after it is burned.
2. **Ticket.** The Claw is free here, once per UTC day, unlike the 2 tUSD on NEAR. A won play has 75% odds of a rare card and a lost one 25%.
3. **Pack.** `open_season_pack` spends the ticket and asks for a random number. `fill_season_pack` reserves one card from what is left. If the last card went to someone else first, the ticket comes back.
4. **Collect.** `collect_card` moves the NFT to the player's wallet. It is a second approval, because the card is not known when the pack is opened. A card that is not collected yet stays reserved.
5. **Redeem.** `redeem_card` burns the NFT and writes a `Redemption` account naming who is owed the physical card. Shipping is not built.

These are devnet test tokens. Before real claims on mainnet, this needs a limit per person (see Known limits), permanent storage for the metadata, a shipping process and a security review.

## Which chain runs what

| Instruction | Runs on | Signed by | Purpose |
| --- | --- | --- | --- |
| `create_duel`, `delegate_duel` | Solana, one transaction | Host wallet | Open a lobby and hand it to the nearest rollup |
| `earn_ticket`, `save_deck` | Solana | Player wallet | Claim a free ticket, save a custom deck |
| `open_pack`, `retry_pack` | Solana | Player wallet | Spend a ticket and ask for the random number |
| `fill_pack` | Solana | VRF oracle only | Put the cards in the pack |
| `claim_coins`, `open_yield_deck`, `collect_yield`, `cash_out` | Solana | Player wallet | Get coins, earn, and take them back |
| `host_bet`, `guest_bet`, `release_bet` | Solana | Player wallet | Stake a deck on a match, or take back a stake no match will settle |
| `set_rates` | Solana | Keeper or program owner | Update the yearly rates |
| `open_vault`, `fund_reserve`, `set_keeper`, `seed_bet` | Solana | Program owner | Set up the vault |
| `start_season`, `mint_card`, `set_season_window` | Solana | Program owner | Set up the White Flare season |
| `play_claw`, `open_season_pack`, `retry_season_pack` | Solana | Player wallet | Get and spend a Season Ticket |
| `fill_season_pack` | Solana | VRF oracle only | Reserve a random card |
| `collect_card`, `redeem_card` | Solana | Player wallet | Take the NFT, or burn it for the physical card |
| `ping` | Rollup | Host session key | Show that the host is still there |
| `join_duel` | Rollup | Guest wallet | Take the seat and register a session key |
| `play_turn` | Rollup | Session key | Send a whole turn and ask for the roll |
| `resolve_turn` | Rollup | VRF oracle only | Land the attack |
| `retry_roll`, `claim_timeout`, `forfeit`, `cancel_duel` | Rollup | Session key | Recover or leave |
| `finish_duel` | Rollup | Anyone | Return the duel and schedule `settle` |
| `settle` | Solana | Nobody (or anyone, as a fallback) | Update ratings, move the stakes, return rent, close the duel |

## Accounts

| Account | Address seeds | Lives on | Holds |
| --- | --- | --- | --- |
| `Duel` | `duel`, host, host session key | Rollup during the match | Players, session keys, the whole game, the move log |
| `Profile` | `profile`, player | Solana, never delegated | Rating, wins, losses, draws |
| `Player` | `player`, player | Solana, never delegated | Unlocked cards, tickets, saved decks |
| `Season` | `season` | Solana | The season window and stock. Owns the cards still in packs |
| `Pass` | `pass`, player | Solana | Season Tickets and the card waiting to be collected |
| Card, collection | `card`, number / `collection` | Solana, owned by Metaplex Core | The NFTs |
| `Redemption` | `redeem`, number | Solana | Who is owed a physical card |
| `Vault` | `vault` | Solana | Rates, reserve and total deposits. Can mint tUSD and owns the pot |
| tUSD, pot | `tusd` / `pot` | Solana, owned by the token program | The coin, and every coin deposited or in reserve |
| `YieldDeck` | `yield`, player, slot 0–4 | Solana | One deposit |
| `Bet` | `bet`, player, slot 0–4 | Solana | A deck's battle wallet: winnings, and the stake of its current match |
| `Claim` | `claim`, player | Solana | When the wallet last took free coins |
| Treasury | `treasury` | Solana | The host's deposit for a new guest's profile |

One match writes one account, so matches never wait for each other. Profiles stay on Solana, so a player's rating is never locked inside a match.

## Performance choices

- **Nearest region.** The page times each public rollup as the battle screen opens, and opens the lobby on the fastest.
- **One round trip per move.** The blockhash is fetched ahead of time and the socket stays open, so nothing is fetched before sending.
- **Push, not polling.** Both screens follow the duel account. A read every few seconds only runs if the socket goes quiet.
- **One transaction per turn.** Energy, retreat and attack travel together.
- **Guests skip Solana.** Joining is a rollup transaction, so there is no confirmation to wait for.
- **No Anchor client in the page.** The instruction and account code is written by hand and checked against the generated IDL (`pnpm test:rollup-client`).
- **Separate bundles.** NEAR and Solana pages have separate layouts, so neither loads the other's wallet code.

### Measured

One full match of 19 turns on devnet, played from Southeast Asia on the Singapore rollup, 22 December 2026. "Local" is the same client against MagicBlock's validator and VRF oracle on one machine, so it leaves out network distance.

| Step | Devnet | Local |
| --- | --- | --- |
| Open a lobby (Solana) | 890 ms | 157–530 ms |
| Lobby reaches the rollup | 135 ms | about 10 ms |
| Join a match, with 0 SOL | 273 ms | 22–69 ms |
| Move accepted (median) | 71 ms | 11–13 ms |
| Attack resolved on both screens, random number included (median) | 92 ms | 49–71 ms |
| Slowest attack | 108 ms | 243 ms |
| Settled on Solana, no signature | 1,317 ms | not measured |

The host spent 0.0035 SOL, most of it to create both players' profiles. The guest spent nothing.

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
- **Same rules as NEAR.** 270 recorded games, 90 of them with custom decks, give identical results in both engines.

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
- The arcade game runs in the browser, so the program cannot check that it was played. The daily limit is what holds tickets back, and a player can use more wallets.
- The Claw limit is per wallet too, so one person with 23 wallets could empty the season for the price of network fees.
- The same goes for bets: a player with two wallets can bet against themselves, which only costs them the 5%.
- Free coins are per wallet as well. They are test tokens, so this only drains the test reserve faster.
- After an upgrade, a rollup can run the old program for a few minutes. Matches opened there fail until it catches up.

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
solana program dump -u devnet CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d target/deploy/mpl_core.so   # once, for the season tests
cargo +stable test --manifest-path tests-rollup/Cargo.toml    # full matches, the season, yield decks and bets, in one process
node scripts/deploy.mjs                                       # deploy or upgrade on devnet

# app/
pnpm test:rollup-client   # the page's client matches the program
pnpm e2e:rollup           # a real match on devnet, with timings
pnpm season:metadata      # write the NFT metadata, then commit and push it
pnpm season:setup         # start the season and mint the 23 cards (devnet, program owner)
pnpm yield:dry            # read the Meteora rates and print them
pnpm yield:setup          # create tUSD and the vault, set the rates, fill the reserve (devnet, program owner)
pnpm yield:rates          # update the rates (devnet, keeper)
pnpm yield:seed <player> <deck number> <tUSD>   # give a deck coins to bet with (devnet, program owner)
pnpm dev                  # then open /solana
```

`app/` settings, all optional: `NEXT_PUBLIC_SOLANA_RPC`, `NEXT_PUBLIC_MAGICBLOCK_ROUTER`. For a local rollup, build with `--features localnet` and set `NEXT_PUBLIC_VRF_QUEUE` and `NEXT_PUBLIC_PACK_QUEUE` to the test queues. Never deploy that build: the test queue's key is public.
