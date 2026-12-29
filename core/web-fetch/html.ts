/**
 * Walking a page's tags with htmlparser2, whose time grows with the page's length whatever the page holds.
 * A page nested deeper than MAX_DEPTH is refused: closing a tag searches the open ones, so depth multiplies the time.
 */
import { Parser } from 'htmlparser2';

/** Browsers stop nesting at 512; a page past this limit was made to be slow to read. */
const MAX_DEPTH = 2000;

export type Attributes = Readonly<Record<string, string>>;

export interface HtmlEvents {
  /** Names are lowercase in HTML; attribute values have their entities decoded. */
  open(name: string, attributes: Attributes): void;
  /** Called for every opened tag, void and unclosed ones included, innermost first. */
  close(name: string): void;
  text(text: string): void;
}

export function walkMarkup(markup: string, events: HtmlEvents, xml = false): void {
  let depth = 0;
  const parser = new Parser({
    onopentag(name, attributes) {
      if (++depth > MAX_DEPTH) throw new Error(`the page nests more than ${MAX_DEPTH} elements deep`);
      events.open(name, attributes);
    },
    onclosetag(name) {
      depth -= 1;
      events.close(name);
    },
    ontext(text) { events.text(text); },
  }, { xmlMode: xml });
  parser.write(markup);
  parser.end();
}
