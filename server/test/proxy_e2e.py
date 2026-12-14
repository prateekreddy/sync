"""
End-to-end proof that the proxied Plane tool surface cannot walk around the lease.

Adding Plane's own MCP gives agents `update_issue`, which sets `assignees` and
`state` — the two fields that *are* the lease as far as Plane's UI is concerned.
If that call is not gated, the whole gateway is decorative: an agent would simply
assign itself and proceed, which is the failure measured in docs/race2.py.

  GATEWAY=http://localhost:8788 PROJECT=<uuid> T1=.. T2=.. python3 proxy_e2e.py

Section 7 runs when KEPT (a project switched with `cli project-mode <uuid>
annotate`) and KEPT_ITEM (a work item in it) are also set, and is skipped
otherwise. It leaves one comment, one notes entry and a state change on KEPT_ITEM.
"""
import json, os, sys, time, urllib.error, urllib.request, uuid

GW = os.environ["GATEWAY"]
PROJECT = os.environ["PROJECT"]
T1, T2 = os.environ["T1"], os.environ["T2"]

RUN = uuid.uuid4().hex[:8]
ok = True


def http(token, method, path, body=None):
    req = urllib.request.Request(
        GW + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {token}",
                 **({"Content-Type": "application/json"} if body is not None else {})})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def tool(token, name, **args):
    """Invoke through the MCP surface, exactly as an agent would."""
    st, body = http(token, "POST", "/v1/tools/call", {"name": name, "arguments": args})
    if st >= 400:
        return st, body
    # Native tools return their JSON payload as text content.
    try:
        return st, json.loads(body["content"][0]["text"])
    except (KeyError, ValueError, IndexError):
        return st, body


def check(label, cond, detail=""):
    global ok
    ok = ok and cond
    print(f"  {'PASS' if cond else 'FAIL'}  {label}{('  — ' + detail) if detail else ''}")


print("\n1. one surface, two halves")
st, cat = http(T1, "GET", "/v1/tools")
names = {t["name"]: t["source"] for t in cat["tools"]}
check("gateway tools present", {"capture", "claim", "complete"} <= names.keys())
check("plane tools present", {"create_cycle", "update_issue", "list_states"} <= names.keys(),
      f"{sum(1 for s in names.values() if s == 'plane')} proxied")
check("gateway tools are not shadowed", names.get("claim") == "gateway")

print("\n2. native tools work through the tool surface")
st, item = tool(T1, "capture", projectId=PROJECT,
                title=f"Proxy surface check {RUN}",
                body="Created through /v1/tools/call rather than the REST route.")
check("capture via tools/call creates an item", bool(item.get("workItemId")), item.get("readableId", str(item)))
ITEM = item["workItemId"]

print("\n3. sub-items")
st, child = tool(T1, "capture", projectId=PROJECT,
                 title=f"Child of the proxy check {RUN}",
                 body="A real decomposition, so the parent becomes a container.",
                 parentId=ITEM)
check("capture accepts parentId", child.get("parentId") == ITEM, str(child.get("parentId")))

st, refused = http(T2, "POST", "/v1/claim", {"projectId": PROJECT, "workItemId": ITEM})
check("a parent with an open sub-item is not claimable",
      st == 409 and refused.get("error") == "NOT_CLAIMABLE",
      "; ".join(refused.get("blockers", [])) or refused.get("message", ""))

st, c = http(T1, "POST", "/v1/claim", {"projectId": PROJECT, "workItemId": child["workItemId"]})
check("the child itself is claimable", st == 200, c.get("error", "claimed"))
http(T1, "POST", "/v1/complete", {"workItemId": child["workItemId"],
                                  "epoch": c["lease"]["epoch"], "outcome": "Child done.", "close": True})

# Poll: `complete` ends the lease synchronously but mirrors the state into Plane
# asynchronously, and "is this child finished?" is answered from Plane. The lag is
# in the safe direction — the parent stays withheld a moment longer — so the
# guarantee under test is "becomes claimable", not "is claimable instantly".
for delay in (0, 0.5, 1, 2, 4):
    time.sleep(delay)
    st, freed = http(T2, "POST", "/v1/claim", {"projectId": PROJECT, "workItemId": ITEM})
    if st == 200:
        break
check("finishing the last sub-item frees the parent", st == 200, freed.get("error", "claimable"))

print("\n4. the proxied surface cannot bypass the lease")
# T2 holds ITEM from the step above. T1 does not — and must not be able to take it
# by writing Plane directly.
st, bypass = http(T1, "POST", "/v1/tools/call", {
    "name": "update_issue",
    "arguments": {"project_id": PROJECT, "issue_id": ITEM,
                  "issue_data": {"assignees": []}}})
check("a non-holder cannot set assignees via update_issue",
      st == 403 and bypass.get("error") == "NOT_HOLDER", bypass.get("error", ""))

st, bypass2 = http(T1, "POST", "/v1/tools/call", {
    "name": "update_issue",
    "arguments": {"project_id": PROJECT, "issue_id": ITEM,
                  "issue_data": {"state": str(uuid.uuid4())}}})
check("a non-holder cannot move state via update_issue",
      st == 403 and bypass2.get("error") == "NOT_HOLDER", bypass2.get("error", ""))

st, allowed = http(T1, "POST", "/v1/tools/call", {
    "name": "update_issue",
    "arguments": {"project_id": PROJECT, "issue_id": ITEM,
                  "issue_data": {"name": f"Proxy surface check {RUN} (renamed)"}}})
check("harmless edits are left alone", st == 200, allowed.get("error", "allowed"))

st, holder_ok = http(T2, "POST", "/v1/tools/call", {
    "name": "update_issue",
    "arguments": {"project_id": PROJECT, "issue_id": ITEM,
                  "issue_data": {"priority": "high"}}})
check("the holder can still work its item", st == 200, holder_ok.get("error", "allowed"))

print("\n5. destructive tools need an explicit capability")
st, denied = http(T1, "POST", "/v1/tools/call", {
    "name": "delete_state", "arguments": {"project_id": PROJECT, "state_id": str(uuid.uuid4())}})
check("delete_state is withheld by default", st == 403 and denied.get("error") == "FORBIDDEN",
      denied.get("error", ""))

print("\n6. attribution survives the proxy")
st, who = http(T1, "POST", "/v1/tools/call", {"name": "get_user", "arguments": {}})
body = who.get("content", [{}])[0].get("text", "{}") if "content" in who else "{}"
try:
    email = json.loads(body).get("email", "")
except ValueError:
    email = ""
check("proxied calls run as the agent's own Plane user, not the service account",
      email and email != "gateway@sync.local", email or str(who)[:120])

print("\n7. a project kept by hand gets comments, state and notes — nothing else")
KEPT, KEPT_ITEM = os.environ.get("KEPT"), os.environ.get("KEPT_ITEM")
if not (KEPT and KEPT_ITEM):
    print("  SKIP  set KEPT and KEPT_ITEM to run this section")
else:
    def call(name, **args):
        return http(T1, "POST", "/v1/tools/call", {"name": name, "arguments": args})

    def kept_refusal(st, body):
        return st == 403 and body.get("error") == "FORBIDDEN" and body.get("mode") == "annotate"

    st, states_raw = call("list_states", project_id=KEPT)
    try:
        states = json.loads(states_raw["content"][0]["text"])
        states = states.get("results", states) if isinstance(states, dict) else states
    except (KeyError, ValueError, IndexError):
        states = []
    by_group = {s.get("group"): s.get("id") for s in states}

    st, b = call("create_issue", project_id=KEPT,
                 issue_data={"name": f"must not exist {RUN}", "description_html": "<p>x</p>"})
    check("create_issue is refused", kept_refusal(st, b), b.get("error", str(st)))
    st, b = call("update_issue", project_id=KEPT, issue_id=KEPT_ITEM, issue_data={"assignees": []})
    check("assignees are refused", kept_refusal(st, b), b.get("error", str(st)))
    st, b = call("update_issue", project_id=KEPT, issue_id=KEPT_ITEM,
                 issue_data={"description_html": "<p>overwritten</p>"})
    check("a description write is refused", kept_refusal(st, b), b.get("error", str(st)))
    if by_group.get("cancelled"):
        st, b = call("update_issue", project_id=KEPT, issue_id=KEPT_ITEM,
                     issue_data={"state": by_group["cancelled"]})
        check("a move to Cancelled is refused", kept_refusal(st, b), b.get("error", str(st)))
    st, b = call("update_issue", project_id=KEPT, issue_id=KEPT_ITEM,
                 issue_data={"state": by_group.get("started") or by_group.get("unstarted")})
    check("a state change needs no lease", st == 200, b.get("error", "allowed"))
    st, b = call("update_issue", project_id=KEPT, issue_id=ITEM,
                 issue_data={"state": by_group.get("started") or by_group.get("unstarted")})
    check("the lease-free allowance does not reach an item in another project",
          st != 200, b.get("error", str(st)))
    st, b = call("add_issue_comment", project_id=KEPT, issue_id=KEPT_ITEM,
                 comment_html=f"<p>proxy check {RUN}</p>")
    check("comments are allowed", st == 200, b.get("error", "allowed"))
    # The gateway's own tools over their routes, where a refusal is an HTTP status
    # rather than an error result in a 200.
    st, b = http(T1, "POST", "/v1/notes",
                 {"projectId": KEPT, "workItemId": KEPT_ITEM, "text": f"proxy check {RUN}"})
    check("notes are allowed", st == 200, b.get("error", "allowed"))
    st, b = http(T1, "POST", "/v1/capture",
                 {"projectId": KEPT, "title": f"must not exist {RUN}", "body": "nothing here"})
    check("capture is refused", kept_refusal(st, b), b.get("error", str(st)))
    st, b = http(T1, "POST", "/v1/link", {"projectId": PROJECT, "workItemId": ITEM,
                                          "relation": "relates_to", "targets": [KEPT_ITEM]})
    check("linking to a kept item from another project is refused", kept_refusal(st, b),
          b.get("error", str(st)))

print(f"\n{'ALL PASS' if ok else 'FAILURES PRESENT'}")
sys.exit(0 if ok else 1)
