"""Makes the made-up repository the fresh-agent sessions work in: a small bank-export tool."""
import os
import random
import subprocess
import sys
from datetime import date, timedelta

root = sys.argv[1]
os.makedirs(root, exist_ok=False)


def write(path, text):
    full = os.path.join(root, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "w") as f:
        f.write(text.lstrip("\n"))


write("README.md", """
# tallyho

Imports bank CSV exports, sorts each transaction into a category, and prints monthly totals.

    python3 -m tallyho samples/2026.csv

Run the tests with `python3 -m unittest`.
""")

write("tallyho/__init__.py", '"""tallyho: monthly totals from bank exports."""\n')

write("tallyho/parse.py", '''
"""Reading bank exports."""
import csv
from dataclasses import dataclass
from datetime import date


@dataclass
class Txn:
    day: date
    description: str
    cents: int
    category: str = ""


def normalize_amount(text: str) -> int:
    """Amount text as integer cents: "1,234.56" -> 123456, "(12.00)" -> -1200, "$5" -> 500."""
    s = text.strip().replace(",", "")
    negative = s.startswith("(") and s.endswith(")")
    if negative:
        s = s[1:-1]
    if s.startswith("$"):
        s = s[1:]
    value = round(float(s) * 100)
    return -value if negative else value


def parse_csv(path):
    """Each row of a bank export as a Txn. Columns: date (YYYY-MM-DD), description, amount."""
    with open(path, newline="") as f:
        return [
            Txn(date.fromisoformat(row["date"]), row["description"], normalize_amount(row["amount"]))
            for row in csv.DictReader(f)
        ]
''')

write("tallyho/categorize.py", '''
"""Sorting transactions into categories by words in their description."""

RULES = [
    ("Groceries", ("TRADER JOE", "SAFEWAY", "WHOLE FOODS")),
    ("Dining", ("CAFE", "PIZZA", "TAQUERIA")),
    ("Transport", ("BART", "LYFT", "SHELL")),
    ("Utilities", ("PG&E", "COMCAST")),
    ("Rent", ("RENT",)),
    ("Transfers", ("TRANSFER TO", "TRANSFER FROM")),
]


def categorize(txn):
    upper = txn.description.upper()
    for category, words in RULES:
        if any(word in upper for word in words):
            txn.category = category
            return txn
    txn.category = "Other"
    return txn
''')

write("tallyho/__main__.py", '''
"""Prints monthly totals by category."""
import sys
from collections import defaultdict

from .categorize import categorize
from .parse import parse_csv


def main(path):
    totals = defaultdict(int)
    for txn in map(categorize, parse_csv(path)):
        totals[(txn.day.strftime("%Y-%m"), txn.category)] += txn.cents
    for (month, category), cents in sorted(totals.items()):
        print(f"{month}  {category:<10} {cents / 100:>10.2f}")


if __name__ == "__main__":
    main(sys.argv[1])
''')

write("tests/__init__.py", "")
write("tests/test_parse.py", '''
import unittest

from tallyho.parse import normalize_amount


class NormalizeAmount(unittest.TestCase):
    def test_plain(self):
        self.assertEqual(normalize_amount("12.50"), 1250)

    def test_thousands(self):
        self.assertEqual(normalize_amount("1,234.56"), 123456)

    def test_parentheses_are_negative(self):
        self.assertEqual(normalize_amount("(12.00)"), -1200)

    def test_dollar_sign(self):
        self.assertEqual(normalize_amount("$5"), 500)

    def test_space_between_thousands(self):
        # The credit union's export writes "1 234.56".
        self.assertEqual(normalize_amount("1 234.56"), 123456)


if __name__ == "__main__":
    unittest.main()
''')

write("tests/test_categorize.py", '''
import unittest
from datetime import date

from tallyho.categorize import categorize
from tallyho.parse import Txn


class Categorize(unittest.TestCase):
    def test_groceries(self):
        self.assertEqual(categorize(Txn(date(2026, 1, 2), "TRADER JOE'S #123", -4512)).category, "Groceries")

    def test_unknown_is_other(self):
        self.assertEqual(categorize(Txn(date(2026, 1, 2), "HARDWARE STORE", -999)).category, "Other")
''')

write("docs/ideas.md", """
# Multi-currency

The new EUR account's exports arrive next month. Three ways to handle them:

1. **Convert on import.** `parse_csv` converts each amount to USD with that day's rate from a `rates/` folder. Nothing after parsing changes.
2. **Keep the original currency.** `Txn` gains `currency`, and the monthly totals convert when they run, with the rate for each transaction's day.
3. **One ledger per currency.** Each account keeps its own currency and its own totals, and transfers between accounts record both sides.

What we know:

- Totals for an account must match the bank's own statement to the cent.
- Rates for past days never change once published.
- A GBP account may follow next year.
- About 2,000 transactions a year, so speed doesn't matter.
""")

# A year of made-up transactions, the same every time.
rng = random.Random(7)
rows = ["date,description,amount"]
start = date(2026, 1, 1)
merchants = [
    ("TRADER JOE'S #123", 40, 140), ("SAFEWAY 0457", 20, 90), ("WHOLE FOODS MKT", 30, 120),
    ("BLUE BOTTLE CAFE", 4, 18), ("PIZZA MY HEART", 12, 40), ("TAQUERIA CANCUN", 10, 30),
    ("BART CLIPPER", 20, 60), ("LYFT RIDE", 9, 45), ("SHELL OIL 5521", 35, 70),
    ("HARDWARE STORE", 8, 80), ("BOOKSHOP WEST", 12, 50),
]
for month in range(1, 13):
    first = date(2026, month, 1)
    rows.append(f"{first.isoformat()},RENT PAYMENT,(2850.00)")
    rows.append(f"{(first + timedelta(days=4)).isoformat()},PG&E ONLINE PAYMENT,({rng.uniform(60, 180):.2f})")
    rows.append(f"{(first + timedelta(days=6)).isoformat()},COMCAST CABLE,(89.99)")
    rows.append(f"{(first + timedelta(days=14)).isoformat()},TRANSFER TO SAVINGS,({rng.choice([500, 750, 1000, 1500]):.2f})")
    if month % 3 == 0:
        rows.append(f"{(first + timedelta(days=20)).isoformat()},TRANSFER TO BROKERAGE,({rng.choice([2000, 3000]):.2f})")
    rows.append(f"{(first + timedelta(days=1)).isoformat()},PAYROLL DEPOSIT,5200.00")
    rows.append(f"{(first + timedelta(days=15)).isoformat()},PAYROLL DEPOSIT,5200.00")
    for _ in range(rng.randint(14, 22)):
        name, low, high = rng.choice(merchants)
        day = first + timedelta(days=rng.randint(0, 27))
        rows.append(f"{day.isoformat()},{name},({rng.uniform(low, high):.2f})")
header, body = rows[0], sorted(rows[1:])
write("samples/2026.csv", "\n".join([header] + body) + "\n")

env = {**os.environ, "GIT_AUTHOR_NAME": "Sam Rivera", "GIT_AUTHOR_EMAIL": "sam@example.com",
       "GIT_COMMITTER_NAME": "Sam Rivera", "GIT_COMMITTER_EMAIL": "sam@example.com",
       "GIT_AUTHOR_DATE": "2026-11-20T10:00:00Z", "GIT_COMMITTER_DATE": "2026-11-20T10:00:00Z"}
for args in (["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "tallyho: monthly totals from bank exports"]):
    subprocess.run(["git", *args], cwd=root, env=env, check=True)
