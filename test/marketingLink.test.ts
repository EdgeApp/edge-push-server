import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  ALLOWED_LINK_KINDS,
  getLinkProblem
} from '../src/server/marketing/marketingLink'

// The limit in marketingLink.ts, typed again so that changing it is deliberate:
const MAX_LINK_LENGTH = 1024

describe('getLinkProblem', function () {
  it('allows the links marketing sends', function () {
    const allowed = [
      'edge://buy',
      'edge://buy/moonpay',
      'edge://buy/moonpay/credit',
      'edge://sell/paybis/sepa',
      'edge://swap',
      'edge://exchange/swap',
      'edge://exchange/swap?buyAsset=monero&sellAsset=bitcoin',
      'edge://exchange/buy?buyAsset=ethereum_0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48&promoId=xmr-challenge',
      'edge://exchange/sell?sellAsset=bitcoin',
      'edge://promotion/nexchange',
      'edge://plugin/creditcard',
      'edge://plugin/creditcard/buy/moonpay/credit',
      'edge://plugin/sepa/sell',
      'edge://modal/fundAccount',
      'edge://scene/earnScene',
      'https://deep.edge.app/swap?af=nexchange',
      'https://deep.edge.app/buy/moonpay/credit?af=onezetty',
      'https://deep.edge.app/exchange/swap?af=qaswapgate&buyAsset=monero',
      'https://deep.edge.app/promotion/nexchange'
    ]
    for (const url of allowed) {
      expect(getLinkProblem(url), url).equals(undefined)
    }
  })

  it('refuses links that spend, sign, log in, recover, or leak addresses', function () {
    const refused = [
      'edge://wc?uri=wc%3Aabc',
      'edge://pay/bitcoin/1BoatSLRHtKNngkdXEeobR76b53LETtpyT?amount=1',
      'bitcoin:1BoatSLRHtKNngkdXEeobR76b53LETtpyT?amount=1',
      'edge://https/bitpay.com/i/abc',
      'edge://redirect/payment?baseCurrencyCode=btc&depositWalletAddress=1abc',
      'https://edge.app/redirect/payment?baseCurrencyCode=btc&depositWalletAddress=1abc',
      'edge://edge/lobby123',
      'edge://recovery?token=abc',
      'edge://recovery#abc',
      'edge://reqaddr?codes=BTC&post=https://evil.example',
      'reqaddr://?codes=BTC&redir=https://evil.example',
      'edge://scene/send2?walletId=abc',
      'edge://fiatprovider/buy/simplex',
      'edge://ramp/buy/paybis',
      'https://edge.app/rewards?data=x'
    ]
    for (const url of refused) {
      expect(getLinkProblem(url), url).a('string')
    }
  })

  it('allows any plugin id, but never a query', function () {
    for (const id of [
      'creditcard',
      'bitrefill',
      'moonpay',
      'libertyx',
      'xanpool'
    ]) {
      expect(getLinkProblem(`edge://plugin/${id}`), id).equals(undefined)
    }
    expect(getLinkProblem('edge://plugin/libertyx/some/partner/page')).equals(
      undefined
    )
    expect(
      getLinkProblem('https://deep.edge.app/plugin/bitrefill?af=x')
    ).equals(undefined)
    // The app merges a link's query over the plugin's own baseQuery and hands
    // it to the partner page, api key and referral code included:
    expect(getLinkProblem('edge://plugin/moonpay?apiKey=pk_live_x')).a('string')
    expect(getLinkProblem('edge://plugin/bitrefill?ref=other')).a('string')
    expect(getLinkProblem('edge://plugin/libertyx?address=1abc')).a('string')
    expect(getLinkProblem('edge://plugin')).a('string')
    expect(
      getLinkProblem('edge://plugin/creditcard/buy/moonpay/credit/extra')
    ).a('string')
  })

  it('refuses spellings the app would not follow from a push', function () {
    const refused = [
      'airbitz://buy',
      'https://dp.edge.app/buy',
      'https://dl.edge.app/?af=nexchange',
      'http://deep.edge.app/buy',
      'EDGE://buy',
      'edge://',
      'edge://buy/',
      'edge://swap/',
      'edge://swap?',
      'edge://swap#top',
      'edge://buy/moonpay/credit/extra',
      'edge://exchange',
      'edge://exchange/transfer',
      'edge://exchange/swap?buyAsset=',
      'edge://exchange/swap?buyAsset=a&buyAsset=b',
      'edge://exchange/swap?buyAsset=a%20b',
      'edge://exchange/swap?buyAsset=a?b',
      'edge://buy?foo=bar',
      'edge://promotion',
      'edge://promotion/a/b',
      'edge://modal/test',
      'edge://scene/earnScene?x=1',
      'edge://scene/walletList',
      'edge://' + 'x'.repeat(2000)
    ]
    for (const url of refused) {
      expect(getLinkProblem(url), url).a('string')
    }
  })

  it('says whether a fragment or a second "?" is the problem', function () {
    expect(getLinkProblem('edge://swap#top')).equals(
      'The url cannot have a fragment.'
    )
    expect(getLinkProblem('edge://exchange/swap?buyAsset=a?b')).equals(
      'The url has more than one "?".'
    )
  })

  it('gives survey advice only on survey links', function () {
    expect(getLinkProblem('edge://exchange/swap?buyAsset=a%20b')).equals(
      'Parameter "buyAsset" needs a plain value.'
    )
    expect(getLinkProblem('edge://exchange/swap?uri=a%20b')).equals(
      'Parameter "uri" needs a plain value.'
    )
    expect(getLinkProblem('edge://scene/webView/x#top')).equals(
      'The url cannot have a fragment.'
    )
    expect(getLinkProblem('edge://scene/webViewer#top')).equals(
      'The url cannot have a fragment.'
    )
  })

  it('refuses dot segments, which a WHATWG parser would collapse into another kind', function () {
    const traversals = [
      'https://deep.edge.app/buy/../pay/bitcoin/1abc?af=x',
      'https://deep.edge.app/plugin/../edge/lobby?af=x',
      'https://deep.edge.app/plugin/../scene/send2?af=x',
      'edge://buy/../recovery',
      'edge://plugin/x/./y',
      'edge://plugin/..',
      'edge://buy/.'
    ]
    for (const url of traversals) {
      expect(getLinkProblem(url), url).contains('"."')
    }
  })

  it('refuses af on the edge:// form, which the app drops silently', function () {
    const problem = getLinkProblem('edge://swap?af=nexchange')
    expect(problem).contains('https://deep.edge.app/')
    expect(getLinkProblem('https://deep.edge.app/swap?af=nexchange')).equals(
      undefined
    )
  })

  describe('survey links', function () {
    const survey = 'https://1zvfhgkjjfy.typeform.com/to/LehMeyre'
    const surveyLink = (uri: string, title: string = 'Survey'): string =>
      `edge://scene/webView?title=${encodeURIComponent(title)}` +
      `&uri=${encodeURIComponent(uri)}`

    it('allows a form on the survey host', function () {
      const encoded = encodeURIComponent(`${survey}?channel=push`)
      const allowed = [
        surveyLink(survey),
        surveyLink(`${survey}?channel=push`),
        surveyLink(`${survey}#channel=push`),
        surveyLink(`${survey}?channel=push&wave=jan-2027#lang=en`),
        surveyLink(survey, "How's Edge? Tell us: 2 questions!"),
        surveyLink(survey, 'Encuesta r\u00e1pida'),
        surveyLink(survey, 'Encuesta ra\u0301pida'),
        surveyLink(survey, 'How\u2019s Edge?'),
        surveyLink(survey, '\u00bfQu\u00e9 opinas?'),
        surveyLink(survey, 'Votre avis\u00a0?'),
        surveyLink(survey, '\u3054\u610f\u898b\u306f\uff1f'),
        surveyLink(survey, 'Rate "Edge" (2 min), 100% private'),
        surveyLink(survey, '2 quick questions'),
        surveyLink(survey, 'Win $20 + more \u{1f389}'),
        surveyLink(survey, '$20 for you'),
        surveyLink(survey, 'We \u2764\ufe0f feedback'),
        surveyLink(survey, '\uc124\ubb38 \uc870\uc0ac'),
        // A "+" is a space and "%2B" is a plus, and only a plus may come first:
        `edge://scene/webView?title=%2B1+vote&uri=${encoded}`,
        `edge://scene/webView?title=Quick+survey&uri=${encoded}`,
        `edge://scene/webView?uri=${encoded}&title=Quick%20survey`,
        `edge://scene/webView?title=Survey&uri=${survey}`,
        `https://deep.edge.app/scene/webView?title=Survey&uri=${encoded}`,
        `https://deep.edge.app/scene/webView?af=promo&title=Survey&uri=${encoded}`
      ]
      for (const url of allowed) {
        expect(getLinkProblem(url), url).equals(undefined)
      }
    })

    it('refuses every other host', function () {
      const hosts = [
        'evil.example',
        'typeform.com',
        'www.typeform.com',
        'other.typeform.com',
        '1zvfhgkjjfy.typeform.com.evil.example',
        'evil1zvfhgkjjfy.typeform.com',
        '1ZVFHGKJJFY.typeform.com',
        '1zvfhgkjjfy.typeform.com.',
        '1zvfhgkjjfy.typeform.com:8443',
        'user:pass@1zvfhgkjjfy.typeform.com',
        '1zvfhgkjjfy.typeform.com@evil.example',
        '1zvfhgkjjfy.typeform.com\\@evil.example',
        ''
      ]
      for (const host of hosts) {
        const url = surveyLink(`https://${host}/to/LehMeyre`)
        expect(getLinkProblem(url), url).contains(`may not open "${host}"`)
      }
    })

    it('refuses every scheme but https', function () {
      const uris = [
        survey.replace('https:', 'http:'),
        survey.replace('https:', 'HTTPS:'),
        survey.replace('https:', ''),
        'javascript:alert(1)',
        'javascript://1zvfhgkjjfy.typeform.com/to/LehMeyre',
        'data:text/html,hi',
        'file:///etc/hosts',
        ` ${survey}`,
        ''
      ]
      for (const uri of uris) {
        expect(getLinkProblem(surveyLink(uri)), uri).contains('https://')
        expect(getLinkProblem(surveyLink(uri)), uri).contains('need a uri')
      }
      expect(getLinkProblem('edge://scene/webView?title=Survey')).contains(
        'need a uri'
      )
    })

    it('refuses anything after the host but a form and plain hidden fields', function () {
      const uris = [
        'https://1zvfhgkjjfy.typeform.com',
        'https://1zvfhgkjjfy.typeform.com/',
        'https://1zvfhgkjjfy.typeform.com/to/',
        'https://1zvfhgkjjfy.typeform.com/to/../login',
        `${survey}/extra`,
        `${survey}?next=https://evil.example`,
        `${survey}?channel=%70ush`,
        `${survey}?channel=a b`,
        `${survey}?channel=push\n`,
        `${survey}?channel="push"`,
        `${survey}#next=https://evil.example`,
        `${survey}#channel=%70ush`,
        `${survey}#channel=a b`
      ]
      for (const uri of uris) {
        expect(getLinkProblem(surveyLink(uri)), uri).contains('/to/<form id>')
      }
    })

    it('refuses a missing or irregular title', function () {
      for (const title of [
        '',
        ' ',
        ' Survey',
        '\u0301Survey',
        '<b>Survey',
        'Survey <b',
        'A > B',
        'A\nB',
        'A\u202eB',
        'A\u200bB',
        '\u3164',
        '\u2800',
        'Survey\u034f',
        'Survey\u3164'
      ]) {
        const url = surveyLink(survey, title)
        expect(getLinkProblem(url), url).contains('need a title')
      }
      expect(getLinkProblem(`edge://scene/webView?uri=${survey}`)).contains(
        'need a title'
      )
      expect(getLinkProblem('edge://scene/webView')).contains('need a title')
    })

    it('refuses other, repeated and badly encoded parameters', function () {
      const link = surveyLink(survey)
      expect(getLinkProblem(`${link}&walletId=abc`)).contains('"walletId"')
      expect(getLinkProblem(`${link}&uri=${survey}`)).contains('repeated')
      expect(getLinkProblem(`${link}&title=Other`)).contains('repeated')
      expect(getLinkProblem('edge://scene/webView?title=100%&uri=x')).contains(
        'percent-encoding'
      )
      expect(getLinkProblem(`${link}&af=promo`)).contains(
        'https://deep.edge.app/'
      )
    })

    it('asks for encoding when the address or title is pasted raw', function () {
      const raw = [
        `edge://scene/webView?title=Survey&uri=${survey}?channel=push`,
        `edge://scene/webView?title=Survey&uri=${survey}#channel=push`,
        `edge://scene/webView?title=Happy?&uri=${survey}`,
        'edge://scene/webView#channel=push'
      ]
      for (const url of raw) {
        expect(getLinkProblem(url), url).contains('Percent-encode')
      }
    })

    it('explains a raw "&" that splits the title', function () {
      const splits = [
        ['Q&A', '"A" needs a plain value'],
        ['Tips & tricks', '" tricks" is not a valid parameter name'],
        ['Q&A=1', 'do not take a "A" parameter']
      ]
      for (const [title, problem] of splits) {
        const url = `edge://scene/webView?title=${title}&uri=${survey}`
        expect(getLinkProblem(url), url).contains(problem)
        expect(getLinkProblem(url), url).contains('"&" is %26')
      }
      expect(getLinkProblem(surveyLink(survey, 'Q&A'))).equals(undefined)
    })

    it('applies the length limit to the link as typed', function () {
      const base = surveyLink(`${survey}?channel=`)
      const longest = base + 'x'.repeat(MAX_LINK_LENGTH - base.length)
      expect(getLinkProblem(longest)).equals(undefined)
      expect(getLinkProblem(longest + 'x')).contains('longer than')
    })

    it('opens no other scene with the same parameters', function () {
      const query = surveyLink(survey).split('?')[1]
      for (const path of [
        'scene/send2',
        'scene/webview',
        'scene/webView/x',
        'scene/pluginView'
      ]) {
        const problem = getLinkProblem(`edge://${path}?${query}`)
        expect(problem, path).contains('scene/earnScene and scene/webView')
      }
      expect(getLinkProblem(`edge://scene/earnScene?${query}`)).contains(
        '"title"'
      )
      expect(getLinkProblem(`edge://exchange/swap?${query}`)).a('string')
      expect(getLinkProblem(`edge://plugin/moonpay?${query}`)).a('string')
    })
  })

  it('names the allowed kinds when it refuses an unknown one', function () {
    const problem = getLinkProblem('edge://wc?uri=x')
    expect(problem).contains('"wc"')
    expect(problem).contains(ALLOWED_LINK_KINDS)
  })
})
