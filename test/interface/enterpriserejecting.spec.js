const expect = require( "chai" ).expect
const events = require( "events" )
const fifo = require( "../../index.js" )

const registrar = require( "../mock/registrar.js" )
const srf = require( "../mock/srf.js" )

/*
  A caller waits in an enterprise queue while an agent's phone rejects every
  call at once (486, as do-not-disturb does). The rings used to multiply until
  the caller left: the failed ring freed the agent for another try 100 mS
  later, and each rejection also started another hunt beside the one already
  retrying, because a hunt only counted once its call existed. SIP-287.

  The mock below follows callmanager's order for this case, which the mocks in
  enterprise.spec.js leave out (they never call fail, and they ring at once):
  - newuac looks the agent's contacts up, which takes a moment;
  - an agent with no contact fails there, with no call and no call.destroyed;
  - otherwise the call is made: early, then call.new;
  - when the phone rejects it (or it is hung up), call.destroyed is emitted on
    the call and then globally, and then fail is called.
*/

/**
 * @param { object } opts
 * @param { Array< string > } opts.agents
 * @param { object } opts.contacts - uri: [ contact ]
 * @param { number } opts.agentretry - mS
 * @param { number } [ opts.lookupms = 1 ] - how long the contact lookup takes
 * @param { Array< string > } [ opts.ringing = [] ] - agents whose phones ring until hung up, where the others reject at once
 * @param { number } [ opts.agentlag = 10 ] - the agents' lag, mS
 */
function makequeue( { agents, contacts, agentretry, lookupms = 1, ringing = [], agentlag = 10 } ) {
  const globaloptions = {
    "registrar": registrar.create(),
    "srf": srf.create(),
    "uactimeout": 5000,
    "agentlag": 10,
    "agentretry": agentretry,
    "minlag": 10
  }

  const mainfifo = fifo.create( globaloptions )
  mainfifo.agents( { "domain": "dummy.com", "name": "fifoname", agents, agentlag } )
  for( const uri of Object.keys( contacts ) ) {
    globaloptions.registrar.addmockcontactinfo( uri, { "contacts": contacts[ uri ] } )
  }

  const stats = {
    /** @type { Array< { uri: string, at: number } > } */
    "rings": [],
    "ringing": 0,
    "maxringing": 0,
    "lookups": 0
  }

  /* calls in flight per agent, as callmanager's callstore counts them */
  const live = new Map()
  const calls = new Set()

  class mockagentcall {
    /**
     * @param { string } uri
     */
    constructor( uri ) {
      this.uri = uri
      this._em = new events.EventEmitter()
      this.hangupcodes = { "USER_GONE": "USER_GONE", "LOSE_RACE": "LOSE_RACE" }
      this.established = false
      this.state = { "establishing": false }
      this.vars = {}
      this.ended = new Promise( ( resolve ) => { this._end = resolve } )
    }

    hangup( reason ) {
      this.hangup_cause = reason
      this._end()
    }

    get entity() {
      return ( async () => {
        return { "uri": this.uri, "ccc": live.get( this.uri ) || 0 }
      } )()
    }

    on( ev, cb ) {
      this._em.on( ev, cb )
    }
  }

  class mockinboundcall {
    constructor() {
      this.uuid = "1"
      this._em = new events.EventEmitter()
      this.vars = {}
      this.hangupcodes = { "SERVER_TIMEOUT": { "reason": "SERVER_TIMEOUT", "sip": 504 } }
    }

    on( e, cb ) {
      this._em.on( e, cb )
    }

    off( /* e, cb */ ) {
    }

    emit( /* ev */ ) {
    }

    async newuac( options, callbacks ) {
      stats.lookups++
      const contactinfo = await globaloptions.registrar.contacts( options.entity.uri )
      /* the lookup and the INVITE going out */
      await new Promise( ( resolve ) => setTimeout( resolve, lookupms ) )

      if( !contactinfo || 0 === contactinfo.contacts.length ) {
        if( callbacks.fail ) callbacks.fail()
        return false
      }

      const agentcall = new mockagentcall( options.entity.uri )
      calls.add( agentcall )
      live.set( agentcall.uri, ( live.get( agentcall.uri ) || 0 ) + 1 )
      stats.rings.push( { "uri": agentcall.uri, "at": Date.now() } )
      stats.ringing++
      stats.maxringing = Math.max( stats.maxringing, stats.ringing )
      if( callbacks.early ) callbacks.early( agentcall )
      globaloptions.em.emit( "call.new", agentcall )

      if( ringing.includes( agentcall.uri ) ) {
        await agentcall.ended
      } else {
        /* the phone answers 486 */
        await new Promise( ( resolve ) => setTimeout( resolve, 5 ) )
        agentcall.hangup( { "reason": "USER_BUSY", "sip": 486 } )
      }

      calls.delete( agentcall )
      live.set( agentcall.uri, live.get( agentcall.uri ) - 1 )
      stats.ringing--
      agentcall._em.emit( "call.destroyed", agentcall )
      globaloptions.em.emit( "call.destroyed", agentcall )
      if( callbacks.fail ) callbacks.fail( agentcall )
      return agentcall
    }
  }

  /* hang up whatever still rings, as the caller leaving would */
  const hangupall = () => {
    for( const c of calls ) c.hangup( c.hangupcodes.USER_GONE )
  }

  return { mainfifo, stats, mockinboundcall, globaloptions, hangupall }
}

/**
 * Ms between one ring and the next
 * @param { Array< { at: number } > } rings
 * @returns { Array< number > }
 */
function gaps( rings ) {
  return rings.slice( 1 ).map( ( r, i ) => r.at - rings[ i ].at )
}

describe( "interface enterprise agent rejecting calls", function() {

  it( "rings a phone that rejects every call once each agentretry, one ring at a time", async function() {
    this.timeout( 5000 )
    this.slow( 3000 )

    const { mainfifo, stats, mockinboundcall } = makequeue( {
      "agents": [ "1000@dummy.com" ],
      "contacts": { "1000@dummy.com": [ "sip:1@d.c" ] },
      "agentretry": 200
    } )

    const reason = await mainfifo.queue( {
      "call": new mockinboundcall(),
      "name": "fifoname",
      "domain": "dummy.com",
      "mode": "enterprise",
      "timeout": 2
    } )

    expect( reason ).to.equal( "timeout" )
    /* 2 S at one ring each 200 mS and a bit: the storm made dozens here, and
       hundreds against babble-sip */
    expect( stats.rings.length ).to.be.within( 5, 11 )
    expect( stats.maxringing ).to.equal( 1 )
    expect( Math.min( ...gaps( stats.rings ) ) ).to.be.at.least( 190 )
  } )

  it( "keeps to one hunt for the caller when other agents have no contact", async function() {
    this.timeout( 5000 )
    this.slow( 3000 )

    const { mainfifo, stats, mockinboundcall } = makequeue( {
      "agents": [ "1000@dummy.com", "1001@dummy.com", "1002@dummy.com", "1003@dummy.com" ],
      "contacts": {
        "1000@dummy.com": [ "sip:1@d.c" ],
        "1001@dummy.com": [],
        "1002@dummy.com": [],
        "1003@dummy.com": []
      },
      "agentretry": 200
    } )

    const reason = await mainfifo.queue( {
      "call": new mockinboundcall(),
      "name": "fifoname",
      "domain": "dummy.com",
      "mode": "enterprise",
      "timeout": 2
    } )

    expect( reason ).to.equal( "timeout" )
    /* the others never ring: each try of them fails at the lookup */
    expect( stats.rings.every( ( r ) => "1000@dummy.com" === r.uri ) ).to.be.true
    expect( stats.maxringing ).to.equal( 1 )
    expect( Math.min( ...gaps( stats.rings ) ) ).to.be.at.least( 190 )
    /* one hunt tries an agent about each 100 mS, so about 20 in 2 S. Each
       rejection used to start another hunt, and it came to about 60. */
    expect( stats.lookups ).to.be.below( 30 )
  } )

  it( "rings no second agent for the caller when one registers while the first is looked up", async function() {
    this.timeout( 5000 )
    this.slow( 2000 )

    const { mainfifo, stats, mockinboundcall, globaloptions, hangupall } = makequeue( {
      "agents": [ "1000@dummy.com", "1001@dummy.com" ],
      "contacts": { "1000@dummy.com": [ "sip:1@d.c" ], "1001@dummy.com": [ "sip:1@e.c" ] },
      "agentretry": 200,
      "lookupms": 30,
      "ringing": [ "1000@dummy.com", "1001@dummy.com" ]
    } )

    /* both register again while the first agent is still being looked up:
       whichever is not being rung is free, and offered the queue */
    setTimeout( () => {
      for( const uri of [ "1000@dummy.com", "1001@dummy.com" ] ) {
        globaloptions.em.emit( "register", { "auth": { uri } } )
      }
    }, 10 )

    const reason = await mainfifo.queue( {
      "call": new mockinboundcall(),
      "name": "fifoname",
      "domain": "dummy.com",
      "mode": "enterprise",
      "timeout": 1
    } )
    hangupall()

    expect( reason ).to.equal( "timeout" )
    expect( stats.rings ).to.have.lengthOf( 1 )
    expect( stats.maxringing ).to.equal( 1 )
  } )
  it( "offers the caller to the next free agent at once when one rejects, whatever its agent lag", async function() {
    this.timeout( 5000 )
    this.slow( 2000 )

    /* as a live queue with an agent delay of 30 s */
    const { mainfifo, stats, mockinboundcall, hangupall } = makequeue( {
      "agents": [ "1000@dummy.com", "1001@dummy.com" ],
      "contacts": { "1000@dummy.com": [ "sip:1@d.c" ], "1001@dummy.com": [ "sip:1@e.c" ] },
      "agentretry": 200,
      "agentlag": 30000,
      "ringing": [ "1001@dummy.com" ]
    } )

    const reason = await mainfifo.queue( {
      "call": new mockinboundcall(),
      "name": "fifoname",
      "domain": "dummy.com",
      "mode": "enterprise",
      "timeout": 1
    } )
    hangupall()

    expect( reason ).to.equal( "timeout" )
    expect( stats.rings.map( ( r ) => r.uri ) ).to.deep.equal( [ "1000@dummy.com", "1001@dummy.com" ] )
    /* waiting out 1000's 30 s lag first kept the caller from 1001 */
    expect( stats.rings[ 1 ].at - stats.rings[ 0 ].at ).to.be.below( 500 )
    expect( stats.maxringing ).to.equal( 1 )
  } )
} )
