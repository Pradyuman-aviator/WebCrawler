# Benchmarks

The last result of each run is in [results.json](results.json). All of them ran
on 31 December 2026 with the local model switched off, so they say nothing
about how well a real model does.

Live postings are kept in `bench/.out`, which is not part of the repository.
Boards change daily, so a new run gives slightly different numbers.

## Job discovery

`discovery.ts` starts from a company's website, as a caller would, and compares
the jobs it finds with the employer's own feed. "dev" employers were looked at
while fixing misses. "test" employers were not, until their first run.

    npx tsx bench/discovery.ts website dev|test
    npx tsx bench/discovery.ts rules dev|test

| Run                              | Employers | Jobs found   | Recall | Mean per employer |
| -------------------------------- | --------: | ------------ | -----: | ----------------: |
| Website, dev, after fixes        |        12 | 498 of 559   |  89.1% |             91.7% |
| **Website, test, first run**     |        12 | 351 of 1,606 |  21.9% |             66.7% |
| Website, test, after fixes       |        12 | 592 of 1,606 |  36.9% |             69.5% |
| Rules only (feed not used), dev  |        12 | 540 of 559   |  96.6% |             91.7% |
| Rules only (feed not used), test |        12 | 595 of 1,606 |  37.0% |             77.9% |

The target of 95% is missed. Every remaining miss on the test employers is
reported to the caller as a failure or as partial:

- Okta (307 jobs): the host name was not found from the test computer.
- Rubrik (235): the site answers 403 to programs.
- Stripe (469 of 717 missing): the list is longer than the 20-page limit.
- Porter (3): a human check.

On the first run Stripe's 7 of 717 jobs were wrongly reported as complete.
That was a silent failure on a live site, and it is fixed.

## Single postings

`postings.ts` uses 710 postings of 13 employers (the first set) and 380 of 8
other employers (the second set). `--show` prints every doubtful pair and every
exclusion.

    npx tsx bench/postings.ts [--show]

**Fields.** Title, company, place and date are read from 24 public pages and
compared with the feed. 91 of 96 are right, none is wrong, and 5 places are
unknown because the page's data has none. Pages answered from that same feed
are left out, since they would prove nothing. Years of experience and pay are
compared with 78 labels in [labels.json](labels.json) for the first set of
labels and 78 for the second. The labels were written from the postings' text
before the program's answer was seen, by the author of the program, so they are
not independent. First labels: 98.7%, then 100% after a fix. Second labels:
**94.9% with one wrong value on the first run**, then 100%. A few lines of the
second labels had been seen earlier, during the eligibility check.

**Duplicates.** 39 pages against their own feed entry, and every pair of
different jobs of one employer.

| Case                                            | Found    | Wrong merges      | Precision |
| ----------------------------------------------- | -------- | ----------------- | --------: |
| First set, as listed, first run                 | 39 of 39 | 6 of 51,694 pairs |     86.7% |
| First set, as listed, after a fix               | 39 of 39 | 0                 |      100% |
| Second set, as listed, first run after that fix | no pages | 0 of 17,857 pairs |       n/a |
| First set, addresses and job numbers hidden     | 33 of 39 | 47                |     41.3% |

The last line is the hard case. 46 of those 47 pairs have the same title and
place, such as one company listing the same role many times. Nothing but the job
number tells them apart.

**Eligibility.** Three made-up people against every posting. Each exclusion was
read by hand, by the author, next to the line it quotes. The first set showed
about 130 wrong ones in 1,008. After fixing those, the second set gave **10
wrong ones in 641 (1.6%)** on its first run, which misses the target of 1%: six
remote jobs marked only in the text, one "Worldwide", two from "3.5 years to 8
years", and one person willing to move. They are fixed. Wrongly letting someone
through was not measured.

**Unsupported claims.** Every value must have a quote that is really in the
source and holds the value's numbers. A fake model that lies answered 37 of the
questions. First run: 1 of 908 (a minimum of 0 years read from "6 months to 3
years"). Now: 0 of 938.

## Silent failures

`faults.ts` reads each kind of source while it works, adds one fault, and reads
it again: 140 cases from 5 sources and 15 faults, against a local test server.
A silent failure is an answer of "ok" or "empty" while the jobs are still
there. First run: 1. Now: 0.

    npx tsx bench/faults.ts

## Crash recovery

`crash.ts` kills the server at a random moment of a 25-page crawl and starts a
new one on the same data. 20 of 20 crawls ended with every page read. Six pages
were read twice.

    npm run build && npx tsx bench/crash.ts

## Main content extraction

`content.ts` scores content extractors on a local copy of
[WCXB](https://github.com/murroughfoley/wcx) with the benchmark's own measure
(word-level F1, averaged over pages). No benchmark page is stored here.

    npx tsx bench/content.ts <path-to-wcxb> dev
    npx tsx bench/content.ts <path-to-wcxb> test

| Extractor                                | Dev F1 (1,497 pages) | Test F1 (511 pages) | ms per page, dev |
| ---------------------------------------- | -------------------: | ------------------: | ---------------: |
| **rs-trafilatura** (`trafilatura` 0.2.0) |            **0.847** |           **0.891** |               43 |
| Defuddle 0.19.13                         |                0.814 |               0.864 |              275 |
| Readability 0.6.0                        |                0.774 |               0.839 |               66 |
| dom-smoothie-js 0.16.0                   |                0.769 |               0.816 |              201 |
| Remove nav, header, footer               |                0.753 |               0.792 |               27 |

The choice was made on dev. The author of rs-trafilatura also wrote the
benchmark and developed on its dev split, so read the test column as the fairer
one. The winner's dev score was checked with the benchmark's `evaluate.py` and
matched (0.8471). Times come from a busy laptop and only show the order of size.
