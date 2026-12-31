import { describe, expect, it } from "vitest";
import { readFacts } from "../src/jobs/facts.js";
import { readRequirements, summary } from "../src/jobs/requirements.js";

const read = (text: string) => summary(readRequirements(text));
const nothing = { required: [], one_of: [], preferred: [] };

describe("requirements", () => {
  it.each([
    [
      "Experience with Java or Python and familiarity with Docker. Kubernetes is preferred.",
      { required: ["docker"], one_of: [["java", "python"]], preferred: ["kubernetes"] },
    ],
    [
      "Experience with Java or Python and Docker; Kubernetes preferred",
      { required: ["docker"], one_of: [["java", "python"]], preferred: ["kubernetes"] },
    ],
    [
      "Requirements:\n- Java, Python, or Go\n- SQL and Linux",
      { required: ["sql", "linux"], one_of: [["java", "python", "go"]], preferred: [] },
    ],
    [
      "Must have\n- React/Vue\nNice to have\n- GraphQL\n- AWS or GCP",
      { required: [], one_of: [["react", "vue"]], preferred: ["graphql", "aws", "gcp"] },
    ],
    [
      "Strong knowledge of Python, Kubernetes is a plus",
      { required: ["python"], one_of: [], preferred: ["kubernetes"] },
    ],
    [
      "Java, Python and Go experience preferred",
      { required: [], one_of: [], preferred: ["java", "python", "go"] },
    ],
    [
      "Experience with at least one cloud platform such as AWS, Azure, GCP",
      { required: [], one_of: [["aws", "azure", "gcp"]], preferred: [] },
    ],
    [
      "Proficiency in one or more of: C, C++, Rust",
      { required: [], one_of: [["c", "c++", "rust"]], preferred: [] },
    ],
    ["What you'll do\n- Go to customers and build React apps\nAbout us\nWe use Kafka.", nothing],
    [
      "What you'll bring\n- Comfort using Git\n- Helpful but not required: experience with PostgreSQL, Redis",
      { required: ["git"], one_of: [], preferred: ["postgresql", "redis"] },
    ],
    ["We will go above and beyond to excel. Rest assured.", nothing],
  ])("%s", (text, expected) => expect(read(text)).toEqual(expected));

  it("quotes the line it relied on", () => {
    const text = "Requirements\n- 2 years with TypeScript in production\n- PostgreSQL";
    expect(readRequirements(text)[0]).toMatchObject({
      skills: ["typescript"],
      evidence: "2 years with TypeScript in production",
    });
  });
});

describe("years of experience", () => {
  it.each([
    ["5+ years in ML systems, with 2+ years authoring papers", "5+"],
    ["At least 3 years of experience in software", "3+"],
    ["We have served customers for 12 years in India.", undefined],
    ["The product is 5 years old.", undefined],
  ])("%s", (text, value) =>
    expect(readFacts("Engineer", "", text).experience_years?.value).toBe(value),
  );
});
