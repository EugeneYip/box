# Modern and future eras — contract (round 14)

User request: deepen technology and eras into modern and future times, with
new buildings, units, vehicles (ships, fleets, planes, rockets) and
infrastructure that match the new technologies. Every new tech follows the
rule of `docs/TECH-UNLOCKS.md`: it unlocks something the player can **see**
and that **changes what happens**, announced in the chronicle the first time a
realm uses it. All models are original low-poly designs at the scale set by
`docs/WORLD-SCALE.md`.

## Eras

Eras 0–3 (Hearth, Bronze, Iron, Enlightened) are unchanged. Four eras follow:

| id | Era | Look of towns |
|---|---|---|
| 4 | Industrial | Brick, iron and glass; chimneys and smoke |
| 5 | Modern | Concrete, steel and electric light; streets lit at night |
| 6 | Atomic | Glass towers, highways and airports |
| 7 | Future | Arcologies, green towers and clean light |

- Two technologies of an era carry a realm into it (as today).
- Pacing at default research speed, on every map (Medium, Large, the World Map
  and the regional maps), for the first realm into each era:

  | Era | First realm (target year, `ERA_YEAR` in `src/sim/civ/tech.js`) |
  |---|---|
  | Bronze | around Year 45 |
  | Iron | around Year 100 |
  | Enlightened | around Year 160 |
  | Industrial | Year 200–260 (225) |
  | Modern | Year 300–360 (325) |
  | Atomic | Year 400–460 (425) |
  | Future | after Year 500 (515) |

  A realm whose study would carry it into its next era before its year is
  slowed toward it, and the art that would complete the era (its second)
  waits in hand until the realm's own year; the world's leading realm, if
  late, is hurried (up to 2.2 times, times the research speed above 1).
  The other realms follow the leader over the next decades: each realm's own
  year for an era lies up to 55 years after the era's year (a fixed share per
  realm and era), so most realms enter an era 30–60 years after the first;
  a follower past its own year is hurried up to 1.5 times.
  (Round 43) Each world aims its first realm at a year of its own for the
  modern eras, up to four years either side of the table's (the Industrial
  era up to four years later), so the first entries are not the same on every
  seed; and at most two realms enter one of the modern eras in any half year
  (a realm ready past that waits with its knowledge in hand).
  Catch-up from neighbors and the laggard floors only lift realms that are
  behind their own year; they never carry a realm into an era early. Big
  maps' extra research (`BIG_RESEARCH`) is held to the same schedule. A
  faster `civTechSpeed` divides every target year by the speed (round 23:
  eras 1–3 were unpaced before, and the World Map's realms stood in the
  Enlightened era by Year 40–70).
- New World Law `civEraCap` (civilization group): the latest era realms may
  reach, Hearth…Future, default Future. A player who wants a medieval world sets
  Enlightened.
- The building flag that currently reuses `era >= 4` for "gilded" (Civilization.js
  inspector) must move to its own field.

## Technologies (ids are stable; requirements in brackets)

### Industrial (era 4)
| Tech | Visible unlock | Behaviour | Owner |
|---|---|---|---|
| `gunpowder` Gunpowder [steelworking, engineering] | Musketeers (soldiers with muskets and smoke puffs); **cannon** replace catapults; star-shaped bastions on walls | Ranged soldiers; sieges faster | Civ + Life (gear) + Fleets (cannon) |
| `steampower` Steam Power [engineering, navigation] | **Steamships**: paddle or screw steamers for trade and transport, with smoke | Faster, larger trade and transport; less weather-bound | Fleets |
| `railways` Railways [steampower, architecture] | **Rail lines** between towns of a realm, stations, **steam trains** | Goods and people move fast along rails (replaces carts on linked towns) | Civ (lines) + Fleets (trains) |
| `industry` Industry [steampower, banking] | **Factories** with chimneys and smoke, workers' row houses | Production and growth; pollution haze near factories | Civ |
| `sanitation` Sanitation [medicine, engineering] | Waterworks, sewers, public baths | Bigger towns, far fewer plague deaths | Civ |
| `ironclads` Ironclads [gunpowder, steampower, steelworking] | **Ironclad** steam warships with cannon | Naval war of the era | Fleets |

### Modern (era 5)
| Tech | Visible unlock | Behaviour | Owner |
|---|---|---|---|
| `electricity` Electricity [industry] | **Power stations**, pylons and lines, **street lights and lit windows at night** | Work and research boost | Civ + Render (night lights) |
| `combustion` Combustion Engine [industry, railways] | **Trucks** and **cars** on roads; **motor freighters** | Road haulage replaces carts; civilian traffic in towns | Fleets |
| `flight` Flight [combustion] | **Airfields**; propeller **mail and transport planes**; war **biplanes** that scout and strafe | Air links between a realm's towns; air scouting in war | Fleets (new air layer) |
| `radio` Radio [electricity] | Radio masts with blinking lights | Diplomacy speed; alliances respond faster | Civ |
| `concrete` Reinforced Concrete [industry, architecture] | **Apartment blocks**; cities grow taller | Larger town caps on the same land | Civ |
| `battleships` Battleships [ironclads, electricity] | Steel **battleships** with turrets; **tanks** and **artillery** with armies | Naval and land war of the era | Fleets |

### Atomic (era 6)
| Tech | Visible unlock | Behaviour | Owner |
|---|---|---|---|
| `jets` Jet Engines [flight, electricity] | **Airports** with runways; **jet airliners** between realms at peace; **jet fighters** in war | Long-range air trade and travel; air war | Fleets |
| `rocketry` Rocketry [jets, radio] | **Launch pads**; **rockets** lift off with plume and trail; **satellites** cross the night sky as moving points | Research boost per satellite; a chronicle milestone for the first launch | Fleets |
| `computing` Computing [radio, concrete] | Research campuses, glowing screens in windows | Research boost | Civ |
| `containers` Container Shipping [combustion, concrete] | **Container ships**; ports with gantry cranes and stacked containers | Bulk sea trade | Fleets + Civ (port) |
| `skyscrapers` Skyscrapers [concrete, electricity] | **High-rise towers** at city centres | Larger city caps | Civ |
| `carriers` Carriers [battleships, jets] | **Aircraft carriers** that launch and recover jets | Air power at sea | Fleets |
| `nuclear` Nuclear Power [electricity, computing] | Power plants with cooling towers and steam | Large work boost (no weapons) | Civ |

### Future (era 7)
| Tech | Visible unlock | Behaviour | Owner |
|---|---|---|---|
| `fusion` Fusion [nuclear] | Fusion plants with a glowing ring | Work and growth boost; factory haze clears | Civ |
| `maglev` Maglev [railways, fusion] | Elevated **maglev** lines with sleek trains | Very fast links between cities | Civ + Fleets |
| `robotics` Robotics [computing] | **Delivery drones** over towns; robot workers | Build and work boost | Fleets (drones) + Civ |
| `vtol` VTOL Transport [jets, robotics] | **Sky taxis** and VTOL transports between towns | Fast local travel | Fleets |
| `arcology` Arcology [skyscrapers, fusion] | **Arcologies**: vast green tower-cities | Very large city caps | Civ |
| `orbital` Orbital Industry [rocketry, fusion] | **Spaceport** with reusable rockets landing; an **orbital station** visible in the sky | Research and gold | Fleets |
| `starships` Starships [orbital, arcology] | **Colony starships** launched to the stars | A realm's late-game milestone: a launch event with a feed and chronicle entry | Fleets + Civ |

No weapons of mass destruction for realms. God powers stay as they are.

## Units and gear by era

Soldiers' visible gear follows the era: muskets (4), rifles and helmets (5),
modern fatigues and rifles (6), armoured suits (7). Traits, XP and
equipment work as today. Life owns the models; Civ sets the gear.

## Vehicles (Fleets module)

New kinds, each with a model, speed, capacity, health and owner, LOD at
distance and a budget per realm and per world size:

- Sea: `steamer`, `ironclad`, `freighter`, `battleship`, `container`, `carrier`.
- Land: `train` (on rail lines), `truck`, `car`, `tank`, `artillery`, `maglev`.
- Air (new layer, altitude above terrain, straight or gently curved routes,
  no terrain pathing): `plane`, `biplane`, `airliner`, `jet`, `drone`, `skytaxi`.
- Space: `rocket` (launch and land or stage away), `satellite` (orbiting
  point of light), `station`, `starship`.
- Older kinds give way gradually as a realm advances (cogs → steamers →
  freighters → container ships; carts → trains and trucks), never all at once.
- Inspector shows each vehicle; powers work on them; storms ground aircraft.

## Infrastructure (Civ, rendered by Buildings)

Rail lines (along roads between linked towns), stations, highways (wider
roads in era 6+), pylons and power lines, airfields and airports with
runways, container ports with cranes, launch pads and spaceports.
Infrastructure follows the terrain, crosses rivers on bridges, and is
visible at mid zoom; at far zoom it reduces to thin lines.

Round 33, grade caps (heights are world units against a one-unit tile; a
storey is about 0.23): rail at most 1:12, guideways 1:10, highways 1:8.
Surveys pay for climbing (`civPath`'s `climb` over a smoothed ground) and
keep to gentle ground; each laid route's level sits between its all-cut
and all-fill profiles, nearer the cut. Embankments and highway side walls
stand at most about 1.5 storeys; higher, the deck rides on slim piers.
A cut deep enough runs in a tunnel (no track drawn; a covered way and a
headwall at each mouth; `seg.tun`, highways `seg.htun`, levels `seg.hy`),
a shallow one is filled so the line rides over the rise at the grade. The
last stretch into a station or out of a switch may ramp half as steeply
again (rail about 1:8), and a branch to a town on a plateau may climb
steeper inside its tunnels, out of sight. A route whose visible stretches
still break the grade by more than about 1.5 units of climb, or that would
need piers over about fourteen storeys, is searched again with climbing
dearer and refused if it fails (a line already running gets twice the
slack on a rebuild). A survey's new line, or a move onto a guideway, is a
trial: it is kept only when every line already running stays laid.

Round 35, line ends. A bore's approach (below the ground with too little
cover for a bore) is at most 0.6 tiles, so a mouth stands only at the foot
of a slope steep enough that the ground is about a storey over the track
within half a tile; on a gentler rise the line rides over on its bank or
viaduct. The mouth is a stone headwall with a dark arched opening, a ring
of voussoirs and two wing walls into the slope (no covered way, nothing
drawn behind it), never over water. No switch stands in or beside a
tunnel. A line end without a station keeps its buffer stop on dry land.
Each highway run ends where its deck is close to the lowest ground under
it and dips into the ground at a short ramp (or runs on into its trunk's
highway at a switch). Trains take their level from the drawn track (rail
and guideway alike) and run only on lines longer than themselves. A
ground edit re-levels and redraws only the stretches it touches, at most
every 2.5 seconds; each stretch and power line keeps its own geometry.

Round 37, ends, bores, junctions and redraws. A line end without a station
is pulled back along its line to the first point over dry land with the
bed within half a storey of the ground (its platform's length behind it
too) when there is one within 4 tiles, else to the nearest on no more
than a low bank (an embankment's end face is drawn down to the ground),
never a viaduct's end in mid-air or over the water; a line end at a
station must meet the platform within a storey (two for a line already
running). A route whose ends cannot be met is refused like one that
breaks the grade. A town's core is never lifted onto a viaduct within a
ramp's length of a line end. A bore shorter than 2 tiles under cover is
filled like a shallow cut, and no switch stands where the trunk goes under
within about 6 tiles ahead of it. A stretch that starts along another (a
branch past its switch, a second line out of the same platform) keeps the
other's level until its bed is clear of it, so the two decks are one
surface. Tunnel mouths that face the same way side by side share one
headwall; wing walls are solid stone a third of the headwall's height
thick with a pale coping, and a headwall stands a little over the slope
across its width. The renderer keeps each stretch's geometry by its
content, so a network laid again reuses every stretch that did not change;
it emits at most about 10 ms of changed stretches a drawn frame, nearest
the camera first; and the solid geometry is held in 64-tile chunks, each
joined and uploaded again only when its own stretches change. A survey
lays its realm's network at most once a turn: a failed trial puts the
network back as it was, and only the realms whose lines changed are laid
again. A train on a line that moved to a guideway, or back to rail, is
taken off it.

Round 39, ends and banks. A highway run ends at its street: its end is cut
back only off the water or a steep cross slope, a run that would be cut
back more than 1.5 tiles, ends within 2 tiles of a bore or is shorter than
4 tiles is not built, and a raised end comes down on its ramp (never into
the ground on the way). The drawn end ramps down to the ground and over its
last tile lies on the ground across its width. A branch's road joins its
trunk's only where the trunk's deck runs past the switch, starting at its
level; no highway runs along another's. A rail bank falls to the ground on
each side to its own toe (about 1:0.8, worked out at each point across the
line); a bed higher than an embankment over the lowest ground across it
rides on a bridge. No bore's mouth opens within 1.3 tiles of the water
unless keeping it back would break the route's grade or pier cap; a bridge
may run up to a headwall on the shore. Mouths within about 40 degrees,
1.25 tiles along, 2.3 across and 0.6 in level share one headwall. A line
end without a station is pulled back first to a clean spot (on the ground,
not in a cut, no water within 1.3 tiles, off streets and plots, room for
its platform on one side); its platform stands on a side with the ground
for it, or is left out.

Round 41, highway ends, mouths, bridge ends and levees. No highway is laid
where its deck's width would cover a building, a ruin or a town's plot.
Each run ends on the near side of the first street it reaches (out into a
town, else back along the run), a road of a paved town at most 2.5 tiles
past its paving's edge, never across it; where none lies on its line a
street of up to four tiles is laid on from the deck's end to the town's
(`seg.hwAccess`). A run keeps the road's grade (at most 0.12 units of climb
over it) and is not built when its end is over water, on ground falling
more than 0.16 across the deck, near or in a bore, or when its end ramp
would meet the ground short of its last tile; the sim's levels carry the
ramps. The deck is drawn at five points across; over its last tile each
lies on the ground, and any the ground stands over is lifted clear. A
bore's mouth stands only where the ground rises 1.3 times a bore's cover
over the line (over the arch) within 0.6 tiles; a bridge runs on over its
bank until the bed is within 0.1 of the ground, bridges short banks between
spans, and ends on a stone abutment; mouths up to 3.3 tiles across, 1.5
along and 1.2 in level apart share one headwall. A levee's 3 x 1 plot lies
along the shore (water along one long side, land along the other, the
shoreline within about 22 degrees), its pump house's outfall to the water,
end to end with its town's other levees where it can, its pump house on
the highest ground under it.

## Acceptance

- A 600-year Medium run at default speed reaches the Future era in at least
  one realm, with every new unlock visible and announced at least once.
- On Vast, at least one realm reaches the Modern era by Year 400.
- `civEraCap` holds realms at the chosen era.
- Frame and tick cost stay within the round-13 budgets on Medium and Vast
  (see `docs/WORLD-SCALE.md`).

## Round 14 additions

See `docs/TECH-BREADTH.md` for the food, medicine, biome, city-development
and urban-planning branches, urban renewal and heritage, the new units
(firefighters, doctors, tractors, fire engines, ambulances, trams, rescue
helicopters), the advanced boats (tankers, cruise liners, icebreakers,
submarines, patrol boats, hovercraft, hydrofoils, research vessels, solar
trimarans, autonomous cargo ships) and the new "Technology" god powers.
