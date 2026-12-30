// Names for breakout rooms: a verb, a noun and an adverb that sound like an
// activity, "polishing-thrusters-gladly", so that the rooms are easy to tell
// apart and to say.
//
// Any word may meet any other, so each must work with all of them. None is an
// agent's name, or work an agent might really be doing ("testing"), which a
// room's name would seem to report.

import { randomInt } from 'node:crypto';

export const VERBS = `
adjusting admiring aligning applauding arranging assembling auctioning
balancing befriending borrowing bouncing buffing calibrating carrying charting
chasing collecting counting decorating delivering dusting engraving exhibiting
gathering gilding greeting guarding hiding hoisting hugging inventing juggling
launching lending lifting mending numbering ordering organizing packing
painting parading photographing polishing rearranging recycling renting
rescuing rewiring rotating saluting salvaging scrubbing serenading sketching
sorting spinning stacking straightening tickling tidying trading unpacking
weighing
`
    .trim()
    .split(/\s+/);

export const NOUNS = `
accordions altimeters amplifiers anchors androids antennas barometers batteries
beacons bicycles binoculars blueprints boosters bulkheads calculators capacitors
capsules catapults chandeliers clocks cogwheels compasses dynamos engines
flywheels gadgets gearboxes generators gondolas gyroscopes hovercrafts
jetpacks kettles ladders lanterns lasers lighthouses locomotives magnets
microscopes oscillators parachutes periscopes pianos propellers pulleys radars
robots satellites spaceships spacesuits sprockets submarines sundials teapots
telescopes thermostats thrusters toasters tractors transistors turbines
typewriters umbrellas
`
    .trim()
    .split(/\s+/);

export const ADVERBS = `
absently amply boldly bravely breezily briskly brightly calmly casually
cheerfully cleverly cosily daintily daringly deftly dreamily eagerly earnestly
elegantly fondly gallantly generously gently gladly gleefully gracefully grandly
happily heartily heroically jauntily jovially joyfully kindly lavishly lazily
leisurely lightly loudly merrily mildly mysteriously neatly nimbly nobly
patiently peacefully playfully politely proudly quietly serenely silently
sleepily smoothly softly solemnly stylishly swiftly tenderly valiantly warmly
whimsically wistfully
`
    .trim()
    .split(/\s+/);

const pick = (words: readonly string[]) => words[randomInt(words.length)];

/** A random activity, such as "polishing-thrusters-gladly". */
export const activity = (): string => `${pick(VERBS)}-${pick(NOUNS)}-${pick(ADVERBS)}`;
