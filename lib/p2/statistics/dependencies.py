"""P2 research kernel; JSON stdin/stdout. No database or certification authority."""
import json
import math
import statistics
import sys
from datetime import date, timedelta


def analyze(request):
    rows = request['rows']
    variables = request['variables']
    lags = request['lags']
    minimum = request.get('min_pairs', 20)
    if not isinstance(minimum, int) or minimum < 3:
        raise ValueError('min_pairs must be an integer >= 3')
    if not 2 <= len(variables) <= 20 or len(set(variables)) != len(variables):
        raise ValueError('provide 2 to 20 unique variables')
    if not lags or any(type(lag) is not int or not 0 <= lag <= 90 for lag in lags):
        raise ValueError('lags must be integers between 0 and 90')
    if len(rows) > 10000:
        raise ValueError('too many rows')
    by_day = {}
    for row in rows:
        day = date.fromisoformat(row['date'])
        if day in by_day:
            raise ValueError('duplicate date; supply a single scope per request')
        for name in variables:
            value = row.get(name)
            if value is not None and (type(value) not in (float, int) or not math.isfinite(value)):
                raise ValueError('values must be finite numbers or null')
        by_day[day] = row
    results = []
    for source in variables:
        for target in variables:
            if source == target:
                continue
            for lag in sorted(set(lags)):
                pairs = [(row.get(source), by_day.get(day + timedelta(days=lag), {}).get(target))
                         for day, row in sorted(by_day.items())]
                valid = [(x, y) for x, y in pairs if x is not None and y is not None]
                n = len(valid)
                status, coefficient = 'INSUFFICIENT_PAIRS', None
                if n >= minimum:
                    x, y = zip(*valid)
                    if min(x) == max(x) or min(y) == max(y):
                        status = 'CONSTANT_SERIES'
                    else:
                        coefficient = statistics.correlation(x, y)
                        status = 'CALCULATED'
                results.append(dict(source=source, target=target, lag_days=lag, pairs=n,
                                    missing_pairs=len(pairs)-n, pearson_r=coefficient, status=status))
    return dict(method='pearson_calendar_lag_v1', min_pairs=minimum, row_count=len(rows),
                results=results, limitations=['Exploratory association, not causation or forecast validation',
                                               'No adjustment for seasonality or serial dependence',
                                               'Input provenance must be validated by P2 adapter'])


def self_test():
    rows = [{'date': (date(2026, 1, 1)+timedelta(days=i)).isoformat(),
             'x': i*i % 17, 'y': ((i-3)**2 % 17) if i >= 3 else None, 'z': 0} for i in range(30)]
    req = dict(rows=rows, variables=['x', 'y', 'z'], lags=[0, 3], min_pairs=5)
    out = analyze(req)['results']
    hit = next(r for r in out if (r['source'], r['target'], r['lag_days']) == ('x','y',3))
    assert hit['pairs'] == 27 and math.isclose(hit['pearson_r'], 1)
    assert all(r['pearson_r'] is None for r in out if 'z' in (r['source'], r['target']))
    req['rows'] = rows[:2]
    assert all(r['status'] == 'INSUFFICIENT_PAIRS' for r in analyze(req)['results'])
    req['rows'] = [rows[0], rows[0]]
    try:
        analyze(req)
    except ValueError:
        pass
    else:
        raise AssertionError('duplicate date accepted')
    print('PASS: lag, missing values, constant series, insufficient pairs, duplicate dates')


if __name__ == '__main__':
    if sys.argv[1:] == ['--self-test']:
        self_test()
    else:
        json.dump(analyze(json.load(sys.stdin)), sys.stdout, allow_nan=False)
        print()
