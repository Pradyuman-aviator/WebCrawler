/** Skill names and how postings write them. */

const NAMES = `python; java; javascript|js|ecmascript; typescript|ts; c++|cpp; c#|c sharp; kotlin; swift; scala; ruby; php; perl; haskell; elixir; erlang; clojure; dart; lua; matlab; solidity; bash|shell scripting|shell; powershell; sql; pl/sql; html|html5; css|css3; sass|scss; tailwind|tailwind css|tailwindcss; bootstrap;
react|react.js|reactjs; react native; angular|angularjs|angular.js; vue|vue.js|vuejs; svelte; next.js|nextjs; nuxt|nuxt.js; redux; jquery; webpack; vite; node.js|nodejs|node; express.js|expressjs; nestjs|nest.js; deno; django; flask; fastapi; spring boot|springboot; spring framework|spring mvc; hibernate; ruby on rails|rails; laravel; asp.net|asp.net core; .net|dotnet|.net core; graphql; rest api|rest apis|restful apis|restful|restful api|rest; grpc; websockets|websocket; microservices|microservice architecture|microservices architecture;
postgresql|postgres; mysql; mariadb; sqlite; mongodb|mongo; redis; cassandra; dynamodb; elasticsearch|elastic search; opensearch; neo4j; oracle database|oracle db; sql server|ms sql|mssql; snowflake; bigquery; redshift; clickhouse; databricks; firebase; supabase;
aws|amazon web services; azure|microsoft azure; gcp|google cloud|google cloud platform; docker; kubernetes|k8s; terraform; ansible; helm; jenkins; github actions; gitlab ci|gitlab ci/cd; circleci; ci/cd|cicd|continuous integration; argocd; prometheus; grafana; datadog; splunk; nginx; linux; unix; git; github; gitlab; jira; kafka|apache kafka; rabbitmq; airflow|apache airflow; spark|apache spark|pyspark; hadoop; flink|apache flink; hive; dbt; etl; tableau; power bi|powerbi; looker; excel|ms excel|microsoft excel; google sheets; sap; salesforce; servicenow; hubspot; tally;
machine learning|ml; deep learning; nlp|natural language processing; computer vision; llm|llms|large language models|large language model; generative ai|genai|gen ai; rag|retrieval augmented generation|retrieval-augmented generation; prompt engineering; pytorch; tensorflow; keras; scikit-learn|sklearn; pandas; numpy; opencv; hugging face|huggingface; langchain; langgraph; mlops; mlflow; cuda; xgboost; jax; statistics; a/b testing;
android; ios; swiftui; flutter; jetpack compose; unity; unreal engine; opengl; vulkan; figma; sketch; adobe photoshop|photoshop; adobe illustrator|illustrator; adobe xd; after effects|adobe after effects; premiere pro|adobe premiere pro; blender; autocad; solidworks; catia; ansys; revit; staad pro; etabs; primavera; verilog; systemverilog; vhdl; fpga; embedded c; rtos; arduino; raspberry pi; plc; scada; iot; robotics; ros|ros2;
selenium; cypress; playwright; jest; junit; pytest; postman; appium; manual testing; test automation|automation testing; penetration testing; owasp; siem; cybersecurity|cyber security; cryptography; blockchain; web3;
data structures; algorithms; data structures and algorithms|dsa; system design; object-oriented programming|oop|oops|object oriented programming; distributed systems; operating systems; computer networks|computer networking; networking; tcp/ip; design patterns; agile; scrum; kanban; seo; sem; google analytics; google ads; content writing; copywriting; financial modeling|financial modelling; accounting; gst; ifrs; us gaap; crm; erp; communication skills|communication|verbal and written communication|written and verbal communication; problem solving|problem-solving; project management; stakeholder management; data analysis; data visualization|data visualisation; data modeling|data modelling`;

/** Short names that are also words need their exact spelling or company. */
const SPECIAL: Array<[string, RegExp]> = [
  [
    "go",
    /\bGolang\b|\bGo\b(?!\s+(?:to|beyond|above|through|live|the|for|over|on|out|into|back|ahead|deep|from|with|and\b(?! [A-Z])|getter)|-)/g,
  ],
  ["rust", /\bRust\b/g],
  [
    "c",
    /(?<![\w+#/-])C(?=\s*(?:\/|,|&|and|or)\s*C\+\+)|\bC (?:programming|language)\b|(?<=\b(?:in|with|of) )C\b(?![+#\w-])/g,
  ],
  [
    "r",
    /\bR (?:programming|language)\b|(?<=\b(?:Python|SQL|SAS|Julia)(?:,| or| and|\/|, or|, and) ?)R\b(?![&\w])|(?<![\w&])R(?=(?:,| or| and|\/|, or|, and) ?(?:Python|SQL|SAS|Julia)\b)/g,
  ],
  ["spring boot", /\bSpring\b(?! (?:20\d\d|intern\w*|semester|break|framework|mvc|boot))/g],
];

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const names = new Map<string, string>();
for (const entry of NAMES.split(";")) {
  const all = entry.split("|").map((name) => name.trim());
  for (const name of all) if (name) names.set(name, all[0]!);
}
const KNOWN = new RegExp(
  `(?<![\\p{L}\\p{N}+#.@/-])(?:${[...names.keys()]
    .sort((a, b) => b.length - a.length)
    .map(literal)
    .join("|")})(?![\\p{L}\\p{N}+#@]|-\\p{L}{4})`,
  "giu",
);
// A slash list ("React/Vue") names each skill.
const AFTER_SLASH = new RegExp(KNOWN.source.replace("+#.@/-", "+#.@-"), "giu");

export type SkillAt = { name: string; start: number; end: number };
export function skillsIn(text: string): SkillAt[] {
  const found: SkillAt[] = [];
  const add = (name: string, start: number, length: number) => {
    const end = start + length;
    if (!found.some((item) => start < item.end && end > item.start))
      found.push({ name, start, end });
  };
  for (const match of text.matchAll(AFTER_SLASH)) {
    // Common words are skills only when written like names.
    if (
      /^(?:ts|js|rest|node|shell|express|sap|ros|hive|helm|sketch|unity|excel)$/i.test(match[0]) &&
      match[0] === match[0].toLowerCase()
    )
      continue;
    add(names.get(match[0].toLowerCase())!, match.index, match[0].length);
  }
  for (const [name, pattern] of SPECIAL)
    for (const match of text.matchAll(pattern)) add(name, match.index, match[0].length);
  return found.sort((a, b) => a.start - b.start);
}
