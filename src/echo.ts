// Echo, a clothes add-on many players use. It brings its own clothes, and more slots to wear them in.
// Shared by the bots: the original is BC-Bot/shared/echo.ts, each bot has an exact copy. Change the original,
// then `node sync.js copy` in shared.
//
// Its clothes only come off for someone who has Echo too. Anyone else is refused by the game of whoever wears
// them, and the piece is back within a second. Putting something else over one in the same slot is refused as well.
// So a bot that changes what people wear has to answer Echo's hidden message:
//   if (data.Type === "Hidden" && data.Content === ECHO_MESSAGE) {
//       if (data.Sender !== me && hasEchoClothes(data)) send("ChatRoomChat", echoAnswer(data.Sender));
//   }
// Echo's players send it to everyone when they come in, and to us when we do. Send the answer again before a
// second try at taking something off: it may have been missed. Checked with Echo 1.136.14, 2027-01-01.

/** Echo's players tell each other with this hidden message which of its add-ons they have. */
export const ECHO_MESSAGE = "ECHO_INFO2";
const ECHO_CLOTHES = "服装拓展";

export const hasEchoClothes = (message: { Dictionary?: unknown }): boolean =>
    Array.isArray(message.Dictionary) && message.Dictionary.some(d => d?.Type === ECHO_MESSAGE && !!d.Content?.[ECHO_CLOTHES]);

/** "I have it too", for the server's ChatRoomChat. They see Echo's icon on the bot from then on. */
export const echoAnswer = (target: number) => ({
    Type: "Hidden", Content: ECHO_MESSAGE, Target: target,
    Dictionary: [{ Type: ECHO_MESSAGE, Content: { [ECHO_CLOTHES]: { version: "bot", beta: false } } }],
});

/** The ordinary slot behind one of Echo's: "Cloth_..." goes over Cloth, and one is for long sleeves. */
export const slotOf = (group: string): string => group === "长袖子_Luzi" ? "Gloves" : group.split("_")[0];

/**
 * Clothes, so not the body, hair or jewelry. `notClothes` are the ordinary slots this bot leaves alone.
 * Echo's own slots for those start with "Luzi_" or are in Chinese.
 */
export const isClothes = (group: string, notClothes: ReadonlySet<string>): boolean => {
    const slot = slotOf(group);
    return !!slot && !slot.startsWith("Item") && !notClothes.has(slot) && slot !== "Liquid2" && /^(?!Luzi$)\w+$/.test(slot);
};

/** What they wear in these slots, in this order. What Echo puts over an ordinary slot comes first. */
export const wornIn = (worn: string[], slots: string[]): string[] =>
    slots.flatMap(s => worn.filter(g => slotOf(g) === s).sort((a, b) => b.length - a.length));
