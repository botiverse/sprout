const fmt = (n) => "$" + Math.abs(n).toFixed(2);

function settle(bal) {
  const debt = [], cred = [];
  Object.entries(bal).forEach(([p, v]) => {
    if (v < -0.005) debt.push([p, -v]);
    else if (v > 0.005) cred.push([p, v]);
  });
  debt.sort((a, b) => b[1] - a[1]);
  cred.sort((a, b) => b[1] - a[1]);
  const out = [];
  let i = 0, j = 0;
  while (i < debt.length && j < cred.length) {
    const x = Math.min(debt[i][1], cred[j][1]);
    out.push({ from: debt[i][0], to: cred[j][0], amt: x });
    debt[i][1] -= x; cred[j][1] -= x;
    if (debt[i][1] < 0.005) i++;
    if (cred[j][1] < 0.005) j++;
  }
  return out;
}

export default function Splitter() {
  const [people, setPeople] = useSharedState("people", ["Alice", "Bob", "Cara"]);
  const [expenses, setExpenses] = useSharedState("expenses", []);
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [amt, setAmt] = useState("");
  const [payer, setPayer] = useState("");
  const [skip, setSkip] = useState([]);

  const payerNow = people.includes(payer) ? payer : people[0];
  const among = people.filter((p) => !skip.includes(p));
  const amount = parseFloat(amt);
  const canAdd = payerNow && among.length > 0 && amount > 0;

  const addPerson = () => {
    const n = name.trim();
    if (!n || people.includes(n)) return;
    setPeople([...people, n]);
    setName("");
  };
  const addExpense = () => {
    if (!canAdd) return;
    setExpenses([...expenses, { id: Date.now(), desc: desc.trim() || "Expense", amount: Math.round(amount * 100) / 100, payer: payerNow, among }]);
    setDesc(""); setAmt(""); setSkip([]);
  };
  const involved = (p) => expenses.some((e) => e.payer === p || e.among.includes(p));

  const bal = {};
  people.forEach((p) => (bal[p] = 0));
  expenses.forEach((e) => {
    bal[e.payer] = (bal[e.payer] || 0) + e.amount;
    const share = e.amount / e.among.length;
    e.among.forEach((p) => (bal[p] = (bal[p] || 0) - share));
  });
  const total = expenses.reduce((s, e) => s + e.amount, 0);
  const plan = settle(bal);

  return (
    <Stack gap="md">
      <Card>
        <CardHeader><CardTitle>People</CardTitle></CardHeader>
        <CardContent>
          <Stack gap="sm">
            <Row gap="xs" wrap>
              {people.map((p) => (
                <Button key={p} size="sm" variant="outline" disabled={involved(p)}
                  onClick={() => setPeople(people.filter((x) => x !== p))}>
                  {p}{involved(p) ? "" : " ✕"}
                </Button>
              ))}
            </Row>
            <Row gap="sm" align="end">
              <Input label="Add person" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
              <Button variant="outline" onClick={addPerson} disabled={!name.trim()}>Add</Button>
            </Row>
          </Stack>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>New expense</CardTitle></CardHeader>
        <CardContent>
          <Stack gap="sm">
            <Row gap="sm">
              <Input label="What" placeholder="Dinner" value={desc} onChange={(e) => setDesc(e.target.value)} />
              <Input label="Amount" type="number" placeholder="0.00" value={amt} onChange={(e) => setAmt(e.target.value)} />
            </Row>
            <Text size="small" tone="muted">Paid by</Text>
            <Row gap="xs" wrap>
              {people.map((p) => (
                <Button key={p} size="sm" variant={p === payerNow ? "primary" : "outline"} onClick={() => setPayer(p)}>{p}</Button>
              ))}
            </Row>
            <Text size="small" tone="muted">Split between</Text>
            <Row gap="sm" wrap>
              {people.map((p) => (
                <Checkbox key={p} label={p} checked={!skip.includes(p)}
                  onCheckedChange={(c) => setSkip(c ? skip.filter((x) => x !== p) : [...skip, p])} />
              ))}
            </Row>
            <Row><Button variant="primary" disabled={!canAdd} onClick={addExpense}>Add expense</Button></Row>
          </Stack>
        </CardContent>
      </Card>

      {expenses.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Expenses · {fmt(total)}</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <TableHeader><TableRow>
                <TableHead>What</TableHead><TableHead>Paid by</TableHead><TableHead>Split</TableHead>
                <TableHead align="right">Amount</TableHead><TableHead align="right"> </TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {expenses.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell>{e.desc}</TableCell>
                    <TableCell>{e.payer}</TableCell>
                    <TableCell>{e.among.length === people.length ? "Everyone" : e.among.join(", ")}</TableCell>
                    <TableCell align="right">{fmt(e.amount)}</TableCell>
                    <TableCell align="right">
                      <Button size="xs" variant="ghost" onClick={() => setExpenses(expenses.filter((x) => x.id !== e.id))}>✕</Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle>Balances & settle up</CardTitle></CardHeader>
        <CardContent>
          <Stack gap="sm">
            <Row gap="xs" wrap>
              {people.map((p) => {
                const v = bal[p] || 0;
                const z = Math.abs(v) < 0.005;
                return (
                  <Badge key={p} appearance="soft" variant={z ? "muted" : v > 0 ? "success" : "danger"}>
                    {p}: {z ? "even" : (v > 0 ? "gets " : "owes ") + fmt(v)}
                  </Badge>
                );
              })}
            </Row>
            <Divider />
            {plan.length === 0 ? (
              <Text tone="muted">All settled — nobody owes anything.</Text>
            ) : plan.map((s, i) => (
              <Text key={i}><span style={{ fontWeight: "bold" }}>{s.from}</span> pays <span style={{ fontWeight: "bold" }}>{s.to}</span> {fmt(s.amt)}</Text>
            ))}
          </Stack>
        </CardContent>
      </Card>
    </Stack>
  );
}
