from chain import R, push
import json


def own(name):
    return dict(trustee=name, beneficiary=name, kind=0, tag='0')


def pay(user, token=1):
    return ('tokens', 'transfer', dict(token_id=token, **{'from': own('prod')}, to=own(user), amount=dict(value=10000), memo=user, data='', flags=0, terms=0))
if __name__ == '__main__':
    t = 1
    trace = push('prod', ('tokens', 'create', dict(precision=2, max_issued=dict(value=1000000))))
    (R / 'token-trace.json').write_text(json.dumps(trace))
    push('prod', ('tokens', 'mint', dict(token_id=t, amount=dict(value=100000), memo='')))
    for a in ('alice', 'buyer', 'other'):
        push(a, ('tokens', 'accept', dict(token_id=t)), ('tokens', 'setState', dict(token_id=t, state=1)), ('nft', 'setAutoDebit', dict(autodebit=False)))
    push('prod', pay('alice'), pay('buyer'), pay('other'))
