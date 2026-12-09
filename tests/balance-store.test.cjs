'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict')
const {bundle,create}=require('./bundle-helper.cjs')
async function fixture(stored={},priceSnapshot,{coin,networkBalance,networkSpendable=networkBalance,networkHeight=104,networkHeaders=networkHeight,transactions=[]}={}){
  const noop=()=>{},data=new Map([['pending-outgoing-reservations:fixture',stored]])
  const coinId=coin?.id??'bitcoin'
  data.set('transactions:fixture',transactions)
  const isBitcoin=id=>id==='bitcoin'
  const api=await bundle('src/store/coinStore.ts',{
    zustand:{create},'coin-modules':{coinModuleRegistry:{isPlugin:id=>!isBitcoin(id),descriptor:()=>undefined}},
    'services/coinService':{coinService:{getCoins:async()=>coin?[coin]:[],saveRuntimeCoins:async coins=>coins}},
    'services/coinApiService':{coinApiService:{getPrices:async()=>priceSnapshot},atomicAmountToBigInt:v=>BigInt(v??0),networkToStatus:()=> 'active'},
    'services/localWalletSnapshot':{isLocalWalletCoin:()=>false},
    'services/privacyWalletService':{privacyWalletService:{onNativeReadinessChange:noop,onNativeRuntimeSnapshot:noop}},'services/privacyBirthService':{privacyBirthService:{}},
    'services/storageService':{storageService:{get:(k,f)=>data.get(k)??f,set:(k,v)=>data.set(k,v)}},
    'services/walletService':{walletService:{getWalletStorageScope:()=> 'fixture',getSessionRevision:()=>0,getSessionMnemonic:()=>undefined}},
    'services/walletSnapshotService':{walletSnapshotService:{fetchBalancesChunked:async()=>({
      items:[{coin:coinId,addresses:['funded']}],
      snapshot:{coins:{[coinId]:{network:{blocks:networkHeight,headers:networkHeaders},balances:{funded:{balance:networkBalance,balance_spendable:networkSpendable}},histories:{}}}},
    })}},
    'store/transactionStore':{useTransactionStore:{getState:()=>({transactions})}},
    'wallet-engines/registry':{walletEngineRegistry:{}},
    'utils/quaiDebugLog':{coinDebugLog:noop,quaiDebugLog:noop,quaiDebugLogError:noop},
    'utils/walletAddressOwnership':{isWalletAddressVariant:async()=>false},
    'utils/privacyCoins':{isPrivacyCoin:()=>false},'utils/accountCoins':{isAccountCoin:c=>!isBitcoin(c?.id)},'utils/utxoCoins':{isUtxoCoin:c=>isBitcoin(c?.id)},
  })
  return api.useCoinStore
}
const transaction=(coinId='coin-a',txHash='AbCd')=>({id:`${coinId}-${txHash}`,coinId,txHash,type:'outgoing',status:'pending',amount:'1',fee:'0.1',from:'CaseAddress',to:'caseaddress',createdAt:new Date().toISOString()})
test('outgoing reservations distinguish the coin and case-sensitive plugin transaction ID',async()=>{
  const store=await fixture()
  store.getState().syncPendingOutgoingReservations([transaction(),transaction('coin-b'),transaction('coin-a','abcd')])
  assert.deepEqual(Object.keys(store.getState().reservedOutgoing).sort(),['coin-a:AbCd','coin-a:abcd','coin-b:AbCd'])
  store.getState().releaseOutgoingReservation('coin-a','AbCd')
  assert.deepEqual(Object.keys(store.getState().reservedOutgoing).sort(),['coin-a:abcd','coin-b:AbCd'])
})
test('old hash-only reservation keys migrate without dropping reservation metadata',async()=>{
  const store=await fixture({AbCd:{...transaction(),balanceBefore:'10',expectedBalanceAfter:'8.9'}})
  assert.equal(store.getState().reservedOutgoing['coin-a:AbCd'].expectedBalanceAfter,'8.9')
})
test('case-different non-EVM addresses do not turn an outgoing balance delta into a self-transfer',async()=>{
  const store=await fixture()
  store.setState({coins:[{id:'coin-a',walletEngine:'plugin',balance:'10',spendableBalance:'10',satsPerCoin:1e8}]})
  await store.getState().applyTransactionBalanceDelta(transaction())
  assert.equal(store.getState().coins[0].balance,'8.9')
  assert.equal(store.getState().reservedOutgoing['coin-a:AbCd'].internal,false)
})
test('quote refresh revalues a plugin-only wallet while balance scans remain busy',async()=>{
  const store=await fixture({}, {prices:{'coin-a':2},updatedAt:Date.now()})
  store.setState({refreshing:true,coins:[{id:'coin-a',walletEngine:'plugin',balance:'3',spendableBalance:'2',fiatValue:99999}]})
  await store.getState().refreshPrices()
  const coin=store.getState().coins[0]
  assert.equal(coin.balance,'3');assert.equal(coin.spendableBalance,'2');assert.equal(coin.fiatValue,6)
  assert.equal(store.getState().refreshing,true)
})

test('Bitcoin reconciliation never counts the funding input or an older credit again',async()=>{
  const time=Date.now()-2000
  const funding='a1'.repeat(32)
  const outgoing={...transaction('bitcoin','b1'.repeat(32)),amount:'0.25',fee:'0.00001',
    createdAt:new Date(time).toISOString(),balanceBefore:'50',expectedBalanceAfter:'49.74999',
    spentOutpoints:[{txid:funding.toUpperCase(),vout:0,satoshis:4_000_000_000}]}
  const incoming=(txHash,amount,offset)=>({coinId:'bitcoin',txHash,amount,type:'incoming',status:'confirmed',
    confirmations:1,createdAt:new Date(time+offset).toISOString()})
  const transactions=[outgoing,incoming(funding,'40',1000),incoming('c1'.repeat(32),'10',-1000),
    incoming('d1'.repeat(32),'0.1',2000)]
  const coin={id:'bitcoin',address:'funded',balance:'49.74999',spendableBalance:'49.74999',status:'active',enabled:true,satsPerCoin:1e8}
  const store=await fixture({},undefined,{coin,networkBalance:4_984_999_000,transactions})
  await store.getState().loadCoins({forceBalances:true,onlyCoinIds:['bitcoin'],skipHistoryRefresh:true,skipIncomingHistoryFetch:true})
  assert.equal(store.getState().coins[0].balance,'49.84999')
  assert.equal(store.getState().coins[0].spendableBalance,'49.84999')
})

test('a current balance preserves new credits when the outgoing reservation is already confirmed', async () => {
  const outgoing = { ...transaction('bitcoin', 'e1'.repeat(32)), amount:'0.25', fee:'0.00001',
    status:'confirmed', blockHeight:104, confirmations:1, balanceBefore:'50', expectedBalanceAfter:'49.74999' }
  const coin = { id:'bitcoin', address:'funded', balance:'55', spendableBalance:'55',
    status:'active', enabled:true, satsPerCoin:1e8 }
  for (const [networkHeight,expected] of [[103,'54.74999'], [104,'55']]) {
    const store = await fixture({}, undefined, { coin, networkBalance:5_500_000_000, networkHeight, transactions:[outgoing] })
    await store.getState().loadCoins({ forceBalances:true, onlyCoinIds:['bitcoin'], skipHistoryRefresh:true,
      skipIncomingHistoryFetch:true })
    assert.equal(store.getState().coins[0].balance,expected)
    assert.equal(store.getState().coins[0].spendableBalance,expected)
  }
})

test('a current account balance is visible before its indexed history arrives',async()=>{
  const coin={id:'xgr',address:'funded',walletEngine:'xgr-account',balance:'0',spendableBalance:'0',
    status:'active',enabled:true,satsPerCoin:1e8}
  for(const [networkHeaders,expected] of [[104,'100'],[105,'0']]) {
    const store=await fixture({},undefined,{coin,networkBalance:'10000000000',networkHeaders})
    await store.getState().loadCoins({forceBalances:true,onlyCoinIds:['xgr'],skipHistoryRefresh:true,skipIncomingHistoryFetch:true})
    assert.equal(store.getState().coins[0].balance,expected)
    assert.equal(store.getState().coins[0].spendableBalance,expected)
  }
})

test('a settled UTXO balance is visible while its history is unavailable', async () => {
  const coin = {id:'bitcoin',address:'funded',balance:'0',spendableBalance:'0',status:'active',enabled:true,satsPerCoin:1e8}
  for (const [networkHeaders, networkSpendable, expected] of [[104,'200000000','2'], [105,'200000000','0'], [104,'0','0']]) {
    const store = await fixture({}, undefined, {coin,networkHeaders,networkBalance:'200000000',networkSpendable})
    await store.getState().loadCoins({forceBalances:true,onlyCoinIds:['bitcoin'],skipHistoryRefresh:true,skipIncomingHistoryFetch:true})
    const refreshed = store.getState().coins[0]
    assert.equal(refreshed.balance,expected)
    assert.equal(refreshed.spendableBalance,expected)
  }
})

test('Altbase keeps locked rewards in the total through a pending debit and balance poll', async () => {
  const coin = {id:'altbase',address:'funded',walletEngine:'altbase-account',balance:'6',spendableBalance:'5',
    status:'active',enabled:true,satsPerCoin:1e18}
  const store = await fixture({}, undefined, {coin,networkBalance:'6000000000000000000',networkSpendable:'5000000000000000000'})
  store.setState({coins:[coin]})
  const outgoing = {...transaction('altbase'),to:'recipient',amount:'4.9',fee:'0.1',balanceBefore:'6'}
  await store.getState().applyTransactionBalanceDelta(outgoing)
  assert.equal(store.getState().coins[0].balance,'1')
  assert.equal(store.getState().coins[0].spendableBalance,'0')
  await store.getState().loadCoins({forceBalances:true,onlyCoinIds:['altbase'],skipHistoryRefresh:true})
  assert.equal(store.getState().coins[0].balance,'1')
  assert.equal(store.getState().coins[0].spendableBalance,'0')
})

test('a responsive chain can have an unavailable balance, distinct from a network-confirmed zero', async () => {
  const coin = {id:'altbase',address:'funded',walletEngine:'altbase-account',balance:'0',spendableBalance:'0',
    balanceVerified:true,status:'active',enabled:true,satsPerCoin:1e18}
  const display = (await bundle('src/utils/privacyBalanceDisplay.ts', {})).privacyBalanceDisplay
  for (const [networkBalance, expected] of [[undefined,false], ['0',true]]) {
    const store = await fixture({}, undefined, {coin,networkBalance})
    store.setState({coins:[coin]})
    await store.getState().loadCoins({forceBalances:true,onlyCoinIds:['altbase'],skipHistoryRefresh:true})
    const current = store.getState().coins[0]
    assert.equal(current.status,'active')
    assert.equal(current.balanceVerified,expected)
    assert.equal(display(current,'ready').hideZero,!expected)
  }
})
