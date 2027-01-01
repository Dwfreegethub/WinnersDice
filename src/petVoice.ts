// Pet voices: some players have an add-on that puts an animal sound behind everything they say, so a yes arrives as
// "yes, purr." and a 2 as "2, arf.". Shared by the bots: the original is BC-Bot/shared/petVoice.ts, each bot has an
// exact copy. Change the original, then `node sync.js copy` in shared.
//
//   const msg = withoutPetVoice(stripOOC(decodeMessage(data)));
//
// The sounds are the ones in our logs up to 2027-01-01. Not for /bot commands: those arrive as they were typed.

const SOUND = "(?:"
    + "pr+|pur+|m+e+o*w+|m+r+[aeo]*w+|mr+p|nya+h?"                                    // cats
    + "|arf|w?ruf+|wr+uf+|gruff|wuf+|woof|bark|yip|yap|awo+"                          // dogs, foxes, wolves
    + "|sq(?:uirk|uork|uawk|ueak|uee|ua|ur|ui|wk|rk)|eep|chirp|tweet|pyon|pon"        // mice, birds, bunnies
    + "|mo+(?:a+h*)?|mu+h+|ba+h|neigh|neah?|whinny|sno?rt|snuff|huff|oink|hiss"       // the farm, and snakes
    + ")";
// "yes, purr." Always a comma before it, so a name like Mew is safe: "buy Mew".
const BEHIND = new RegExp(`\\s*,\\s*${SOUND}\\s*[.!~♥]*$`, "i");
// "yes nya~", without the comma: only behind a word that's plainly an answer.
const ANSWER = new RegExp(`^(\\W*(?:yes|no|y|n|ok|okay|none|open|same|ready|accept|\\d+\\s*[a-z]?))\\s+${SOUND}\\s*[.!~♥]*$`, "i");

/** What they said, without the animal sound behind it. Somebody who only says "purr" keeps it. */
export function withoutPetVoice(said: string): string {
    const text = said.trim(), bare = ANSWER.exec(text)?.[1] ?? text.replace(BEHIND, "");
    return /[\p{L}\p{N}]/u.test(bare) ? bare : said;
}
