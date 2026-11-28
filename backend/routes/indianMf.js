import express from 'express';
import macroDataService from '../services/MacroDataService.js';
import indianMfSectorService from '../services/IndianMfSectorService.js';
import macroCorrelationService from '../services/MacroCorrelationService.js';
import allFundsDirectoryService from '../services/AllFundsDirectoryService.js';
import liveMfAnalyticsService from '../services/LiveMfAnalyticsService.js';
import amfiImportService from '../services/AmfiImportService.js';
import mfapiCacheService from '../services/MfapiCacheService.js';
import holdingsFallbackService from '../services/HoldingsFallbackService.js';
import unifiedAssetService from '../services/UnifiedAssetService.js';
import indianMfRankingService from '../services/IndianMfRankingService.js';
import { isStrictDirectGrowth, resolveAmcName, resolvePlanAndOption, buildCanonicalIdentity, resolveSchemeClassification } from '../utils/schemeFilterUtil.js';

import authenticateToken, { requireRole } from '../middleware/authMiddleware.js';

const router = express.Router();

router.get('/audit-report', (req, res) => {
  const report = amfiImportService.getAuditReport();
  if (!report) {
    return res.status(404).json({ message: 'No import audit report available. Run /api/indian-mf/import first.' });
  }
  res.json(report);
});

router.post('/import', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const result = await amfiImportService.runAtomicImport();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Atomic import failed', details: err.message });
  }
});

router.get('/dashboard-summary', async (req, res) => {
  try {
    const { category = 'all' } = req.query;
    const summary = await liveMfAnalyticsService.getLiveDashboardSummary(category);
    res.json(summary);
  } catch (err) {
    console.error('Error fetching live dashboard summary:', err);
    res.status(500).json({ error: 'Failed to fetch live dashboard summary', details: err.message });
  }
});

let sectorsOverviewCache = null;
let sectorsOverviewCacheTime = null;
const SECTORS_CACHE_TTL = 15 * 60 * 1000; // 15 minutes

router.get('/macro/snapshot', async (req, res) => {
  try {
    const data = await macroDataService.getMacroSnapshot();
    res.json(data);
  } catch (err) {
    console.error('Error fetching macro snapshot:', err);
    res.status(500).json({ error: 'Failed to fetch macro snapshot' });
  }
});

let inFlightSectorsPromise = null;

async function getOrFetchSectorsOverview() {
  if (sectorsOverviewCache && (Date.now() - sectorsOverviewCacheTime < SECTORS_CACHE_TTL)) {
    return sectorsOverviewCache;
  }

  if (!inFlightSectorsPromise) {
    inFlightSectorsPromise = (async () => {
      try {
        const [macro, sectors] = await Promise.all([
          macroDataService.getMacroSnapshot(),
          indianMfSectorService.getAllSectorsWithFunds()
        ]);
        const payload = { macro, sectors };
        sectorsOverviewCache = payload;
        sectorsOverviewCacheTime = Date.now();
        return payload;
      } finally {
        inFlightSectorsPromise = null;
      }
    })();
  }

  return inFlightSectorsPromise;
}

router.get('/sectors-overview', async (req, res) => {
  try {
    const payload = await getOrFetchSectorsOverview();
    res.json(payload);
  } catch (err) {
    console.error('Error fetching sectors overview:', err);
    if (sectorsOverviewCache) {
      return res.json({ cached: true, fallback: true, ...sectorsOverviewCache });
    }
    res.status(500).json({ error: 'Failed to fetch sectors overview', details: err.message });
  }
});

router.get('/sectors/flat', async (req, res) => {
  try {
    const payload = await getOrFetchSectorsOverview();
    const sectors = payload?.sectors || [];

    const flatFunds = [];
    for (const sector of sectors) {
      for (const fund of sector.topFunds) {
        const code = String(fund.schemeCode || fund.id);
        const cachedAum = holdingsFallbackService._getCached(`aum_details_${code}`);
        const isAum = fund.aumMetric === 'AUM' || (fund.aumMetric == null && cachedAum?.aumMetric === 'AUM');
        const isAaum = fund.aumMetric === 'AAUM' || (fund.aumMetric == null && cachedAum?.aumMetric === 'AAUM');

        let cleanAum = null;
        let cleanAaum = null;
        let metric = fund.aumMetric || cachedAum?.aumMetric || null;

        if (isAum) {
          cleanAum = (fund.aumCr !== null && fund.aumCr !== undefined && !isNaN(fund.aumCr) && Number(fund.aumCr) > 0)
            ? Number(fund.aumCr)
            : ((fund.aum !== null && fund.aum !== undefined && !isNaN(fund.aum) && Number(fund.aum) > 0)
              ? Number(fund.aum)
              : (cachedAum && typeof cachedAum.value === 'number' && cachedAum.value > 0 ? Number(cachedAum.value) : null));
          cleanAaum = fund.aaumCr ?? cachedAum?.aaumCr ?? null;
          metric = 'AUM';
        } else if (isAaum) {
          cleanAaum = fund.aaumCr ?? fund.aumCr ?? fund.aum ?? cachedAum?.aaumCr ?? cachedAum?.value ?? null;
          cleanAum = null; // NEVER copy AAUM into aum or aumCr!
          metric = 'AAUM';
        }

        const navDateVal = fund.navDate || fund.date || 'Data Unavailable';
        const aumDateVal = fund.aumProvenance?.asOf || fund.aumDate || null;

        const launchYearVal = fund.launchYear ?? fund.inceptionYear ?? null;

        flatFunds.push({
          ...fund,
          aum: cleanAum,
          aumCr: cleanAum,
          aaumCr: cleanAaum,
          aumMetric: metric,
          indiaMfRank: fund.indiaMfRank ?? null,
          globalMfRank: fund.indiaMfRank ?? null,
          rank: fund.indiaMfRank ?? null,
          overallRank: fund.indiaMfRank ?? null,
          launchYear: launchYearVal,
          inceptionYear: launchYearVal,
          launchDate: fund.launchDate ?? null,
          navDate: navDateVal,
          asOfDate: navDateVal,
          navAsOfDate: navDateVal,
          aumAsOfDate: aumDateVal,
          performanceAsOfDate: navDateVal,
          sectorName: sector.sectorName,
          sectorId: sector.sectorId
        });
      }
    }
    // Sort by AUM descending (largest funds first); null AUM goes to bottom
    flatFunds.sort((a, b) => (Number(b.aum) || 0) - (Number(a.aum) || 0));
    res.json(flatFunds);
  } catch (err) {
    console.error('Error fetching flat sector funds:', err);
    res.status(500).json({ error: 'Failed to fetch flat sector funds' });
  }
});

router.get('/macro/correlation-summary', async (req, res) => {
  try {
    const { indicator = 'repoRate', range = '3y' } = req.query;
    const summary = await macroCorrelationService.getAllSectorsMacroSummary(indicator, range);
    res.json(summary);
  } catch (err) {
    console.error('Error fetching correlation summary:', err);
    res.status(500).json({ error: 'Failed to fetch correlation summary' });
  }
});

router.get('/macro/correlation/:sector', async (req, res) => {
  try {
    const { sector } = req.params;
    const { indicator = 'repoRate', range = '3y' } = req.query;
    const data = await macroCorrelationService.getSectorMacroCorrelation(sector, indicator, range);
    res.json(data);
  } catch (err) {
    console.error(`Error fetching correlation for sector ${req.params.sector}:`, err);
    res.status(500).json({ error: 'Failed to fetch sector correlation' });
  }
});

const EXTRA_SCHEMES_REGISTRY = [
  { id: '118955', name: 'HDFC Flexi Cap Fund Direct Growth', family: 'HDFC Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '120564', name: 'Aditya Birla Sun Life Flexi Cap Fund Direct Growth', family: 'Aditya Birla Sun Life Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '118535', name: 'Franklin India Flexi Cap Fund Direct Growth', family: 'Franklin Templeton Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '120046', name: 'HSBC Flexi Cap Fund Direct Growth', family: 'HSBC Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '120492', name: 'JM Flexicap Fund Direct Growth', family: 'JM Financial Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '140353', name: 'Edelweiss Flexi Cap Fund Direct Growth', family: 'Edelweiss Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '148404', name: 'Bank of India Flexi Cap Fund Direct Growth', family: 'Bank of India Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '122639', name: 'Parag Parikh Flexi Cap Fund Direct Growth', family: 'PPFAS Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '133839', name: 'PGIM India Flexi Cap Fund Direct Growth', family: 'PGIM India Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '120843', name: 'Quant Flexi Cap Fund Direct Growth', family: 'Quant Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '151379', name: 'ITI Flexi Cap Fund Direct Growth', family: 'ITI Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },
  { id: '143793', name: 'Navi Flexi Cap Fund Direct Growth', family: 'Navi Mutual Fund', sectorName: 'Flexi Cap Equity', specifiedType: 'equity', specifiedSub: 'flexi_cap' },

  { id: '120828', name: 'Quant Small Cap Fund Direct Growth', family: 'Quant Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '118778', name: 'Nippon India Small Cap Fund Direct Growth', family: 'Nippon India Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '125497', name: 'SBI Small Cap Fund Direct Growth', family: 'SBI Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '125354', name: 'Axis Small Cap Fund Direct Growth', family: 'Axis Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '147946', name: 'Bandhan Small Cap Fund Direct Growth', family: 'Bandhan Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '145137', name: 'Invesco India Smallcap Fund Direct Growth', family: 'Invesco Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '146196', name: 'Edelweiss Small Cap Fund Direct Growth', family: 'Edelweiss Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '145206', name: 'Tata Small Cap Fund Direct Growth', family: 'Tata Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '120591', name: 'ICICI Prudential Smallcap Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },
  { id: '119212', name: 'DSP Small Cap Fund Direct Growth', family: 'DSP Mutual Fund', sectorName: 'Small Cap Equity', specifiedType: 'equity', specifiedSub: 'small_cap' },

  { id: '118989', name: 'HDFC Mid-Cap Opportunities Fund Direct Growth', family: 'HDFC Mutual Fund', sectorName: 'Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'mid_cap' },
  { id: '119775', name: 'Kotak Emerging Equity Fund Direct Growth', family: 'Kotak Mahindra Mutual Fund', sectorName: 'Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'mid_cap' },
  { id: '127042', name: 'Motilal Oswal Midcap Fund Direct Growth', family: 'Motilal Oswal Mutual Fund', sectorName: 'Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'mid_cap' },
  { id: '118668', name: 'Nippon India Growth Fund Direct Growth', family: 'Nippon India Mutual Fund', sectorName: 'Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'mid_cap' },
  { id: '120505', name: 'Axis Midcap Fund Direct Growth', family: 'Axis Mutual Fund', sectorName: 'Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'mid_cap' },
  { id: '119716', name: 'SBI Magnum Midcap Fund Direct Growth', family: 'SBI Mutual Fund', sectorName: 'Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'mid_cap' },
  { id: '125307', name: 'PGIM India Midcap Opportunities Fund Direct Growth', family: 'PGIM India Mutual Fund', sectorName: 'Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'mid_cap' },
  { id: '118834', name: 'Mirae Asset Midcap Fund Direct Growth', family: 'Mirae Asset Mutual Fund', sectorName: 'Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'mid_cap' },

  { id: '120586', name: 'ICICI Prudential Bluechip Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Large Cap Equity', specifiedType: 'equity', specifiedSub: 'large_cap' },
  { id: '118825', name: 'Mirae Asset Large Cap Fund Direct Growth', family: 'Mirae Asset Mutual Fund', sectorName: 'Large Cap Equity', specifiedType: 'equity', specifiedSub: 'large_cap' },
  { id: '119060', name: 'HDFC Top 100 Fund Direct Growth', family: 'HDFC Mutual Fund', sectorName: 'Large Cap Equity', specifiedType: 'equity', specifiedSub: 'large_cap' },
  { id: '118632', name: 'Nippon India Large Cap Fund Direct Growth', family: 'Nippon India Mutual Fund', sectorName: 'Large Cap Equity', specifiedType: 'equity', specifiedSub: 'large_cap' },
  { id: '119598', name: 'SBI Bluechip Fund Direct Growth', family: 'SBI Mutual Fund', sectorName: 'Large Cap Equity', specifiedType: 'equity', specifiedSub: 'large_cap' },
  { id: '120152', name: 'Kotak Bluechip Fund Direct Growth', family: 'Kotak Mahindra Mutual Fund', sectorName: 'Large Cap Equity', specifiedType: 'equity', specifiedSub: 'large_cap' },

  { id: '118650', name: 'Nippon India Multi Cap Fund Direct Growth', family: 'Nippon India Mutual Fund', sectorName: 'Multi Cap Equity', specifiedType: 'equity', specifiedSub: 'multi_cap' },
  { id: '120823', name: 'Quant Multi Cap Fund Direct Growth', family: 'Quant Mutual Fund', sectorName: 'Multi Cap Equity', specifiedType: 'equity', specifiedSub: 'multi_cap' },
  { id: '120599', name: 'ICICI Prudential Multicap Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Multi Cap Equity', specifiedType: 'equity', specifiedSub: 'multi_cap' },

  // Tax Saver (ELSS) - Strictly isolated under ELSS
  { id: '135781', name: 'Mirae Asset ELSS Tax Saver Fund Direct Growth', family: 'Mirae Asset Mutual Fund', sectorName: 'ELSS Tax Saver', specifiedType: 'elss', specifiedSub: 'elss_funds' },
  { id: '120847', name: 'Quant ELSS Tax Saver Fund Direct Growth', family: 'Quant Mutual Fund', sectorName: 'ELSS Tax Saver', specifiedType: 'elss', specifiedSub: 'elss_funds' },
  { id: '147481', name: 'Parag Parikh ELSS Tax Saver Fund Direct Growth', family: 'PPFAS Mutual Fund', sectorName: 'ELSS Tax Saver', specifiedType: 'elss', specifiedSub: 'elss_funds' },
  { id: '119242', name: 'DSP ELSS Tax Saver Fund Direct Growth', family: 'DSP Mutual Fund', sectorName: 'ELSS Tax Saver', specifiedType: 'elss', specifiedSub: 'elss_funds' },

  // Sectoral / Thematic - Strictly isolated under Sectoral & Thematic
  { id: '120594', name: 'ICICI Prudential Technology Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Sectoral Technology', specifiedType: 'sectoral_thematic', specifiedSub: 'tech' },
  { id: '135800', name: 'Tata Digital India Fund Direct Growth', family: 'Tata Mutual Fund', sectorName: 'Sectoral Technology', specifiedType: 'sectoral_thematic', specifiedSub: 'tech' },
  { id: '118759', name: 'Nippon India Pharma Fund Direct Growth', family: 'Nippon India Mutual Fund', sectorName: 'Sectoral Healthcare', specifiedType: 'sectoral_thematic', specifiedSub: 'pharma' },
  { id: '133859', name: 'SBI Banking & Financial Services Fund Direct Growth', family: 'SBI Mutual Fund', sectorName: 'Sectoral Banking', specifiedType: 'sectoral_thematic', specifiedSub: 'banking' },

  { id: '120834', name: 'Quant Focused Fund Direct Growth', family: 'Quant Mutual Fund', sectorName: 'Focused Equity', specifiedType: 'equity', specifiedSub: 'focused' },

  // Contra Equity
  { id: '119835', name: 'SBI Contra Fund Direct Growth', family: 'SBI Mutual Fund', sectorName: 'Contra Equity', specifiedType: 'equity', specifiedSub: 'contra' },
  { id: '119769', name: 'Kotak Contra Fund Direct Growth', family: 'Kotak Mahindra Mutual Fund', sectorName: 'Contra Equity', specifiedType: 'equity', specifiedSub: 'contra' },

  // Large & Mid Cap Equity
  { id: '119721', name: 'SBI Large & Midcap Fund Direct Growth', family: 'SBI Mutual Fund', sectorName: 'Large & Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'large_mid_cap' },
  { id: '130498', name: 'HDFC Large and Mid Cap Fund Direct Growth', family: 'HDFC Mutual Fund', sectorName: 'Large & Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'large_mid_cap' },
  { id: '119777', name: 'Kotak Equity Opportunities Fund Direct Growth', family: 'Kotak Mahindra Mutual Fund', sectorName: 'Large & Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'large_mid_cap' },
  { id: '120596', name: 'ICICI Prudential Large & Mid Cap Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Large & Mid Cap Equity', specifiedType: 'equity', specifiedSub: 'large_mid_cap' },

  // Hybrid Funds
  { id: '118968', name: 'HDFC Balanced Advantage Fund - Growth Plan - Direct Plan', family: 'HDFC Mutual Fund', sectorName: 'Balanced Advantage Fund', specifiedType: 'hybrid', specifiedSub: 'balanced_adv' },

  // Value Equity
  { id: '120323', name: 'ICICI Prudential Value Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Value Equity', specifiedType: 'equity', specifiedSub: 'value' },
  { id: '118481', name: 'Bandhan Value Fund Direct Growth', family: 'Bandhan Mutual Fund', sectorName: 'Value Equity', specifiedType: 'equity', specifiedSub: 'value' },

  { id: '149800', name: 'Motilal Oswal Nifty 200 Momentum 30 Index Fund Direct Growth', family: 'Motilal Oswal Mutual Fund', sectorName: 'Nifty 200 Momentum 30', specifiedType: 'index', specifiedSub: 'nifty200_momentum30' },
  { id: '148703', name: 'UTI Nifty200 Momentum 30 Index Fund Direct Growth', family: 'UTI Mutual Fund', sectorName: 'Nifty 200 Momentum 30', specifiedType: 'index', specifiedSub: 'nifty200_momentum30' },
  { id: '150452', name: 'ICICI Prudential Nifty200 Momentum 30 Index Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Nifty 200 Momentum 30', specifiedType: 'index', specifiedSub: 'nifty200_momentum30' },
  { id: '150657', name: 'HDFC Nifty200 Momentum 30 Index Fund Direct Growth', family: 'HDFC Mutual Fund', sectorName: 'Nifty 200 Momentum 30', specifiedType: 'index', specifiedSub: 'nifty200_momentum30' },
  { id: '151781', name: 'Kotak Nifty 200 Momentum 30 Index Fund Direct Growth', family: 'Kotak Mahindra Mutual Fund', sectorName: 'Nifty 200 Momentum 30', specifiedType: 'index', specifiedSub: 'nifty200_momentum30' },
  { id: '150738', name: 'Tata Nifty200 Momentum 30 Index Fund Direct Growth', family: 'Tata Mutual Fund', sectorName: 'Nifty 200 Momentum 30', specifiedType: 'index', specifiedSub: 'nifty200_momentum30' },

  // Commodities
  { id: '118663', name: 'Nippon India Gold Savings Fund Direct Growth', family: 'Nippon India Mutual Fund', sectorName: 'Commodity Gold', specifiedType: 'commodities', specifiedSub: 'gold' },
  { id: '149775', name: 'ICICI Prudential Silver ETF FOF Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Commodity Silver', specifiedType: 'commodities', specifiedSub: 'silver' },
  { id: '150737', name: 'HDFC Silver ETF Fund of Fund Direct Growth', family: 'HDFC Mutual Fund', sectorName: 'Commodity Silver', specifiedType: 'commodities', specifiedSub: 'silver' },

  // Debt Funds
  { id: '120590', name: 'ICICI Prudential Gilt Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Debt Gilt / Govt Bond', specifiedType: 'debt', specifiedSub: 'gilt' },

  // Nifty Bank & Banking Schemes
  { id: '140087', name: 'Nippon India ETF Nifty Bank BeES', family: 'Nippon India Mutual Fund', sectorName: 'Nifty Bank Index', specifiedType: 'index', specifiedSub: 'nifty_bank' },
  { id: '153250', name: 'SBI Nifty Bank Index Fund Direct Growth', family: 'SBI Mutual Fund', sectorName: 'Nifty Bank Index', specifiedType: 'index', specifiedSub: 'nifty_bank' },
  { id: '149858', name: 'ICICI Prudential Nifty Bank Index Fund Direct Growth', family: 'ICICI Prudential Mutual Fund', sectorName: 'Nifty Bank Index', specifiedType: 'index', specifiedSub: 'nifty_bank' },
  { id: '135853', name: 'HDFC Nifty Bank Index Fund Direct Growth', family: 'HDFC Mutual Fund', sectorName: 'Nifty Bank Index', specifiedType: 'index', specifiedSub: 'nifty_bank' },
  { id: '123693', name: 'Kotak Banking & PSU Debt Fund Direct Growth', family: 'Kotak Mahindra Mutual Fund', sectorName: 'Banking & PSU Debt', specifiedType: 'debt', specifiedSub: 'banking_psu' },
  { id: '120438', name: 'Axis Banking & PSU Debt Fund Direct Growth', family: 'Axis Mutual Fund', sectorName: 'Banking & PSU Debt', specifiedType: 'debt', specifiedSub: 'banking_psu' }
].filter(s => isStrictDirectGrowth(s.name));

let allDirectSchemesCache = null;
let allDirectSchemesCacheTime = 0;
let inFlightAllDirectSchemes = null;
const DIRECT_SCHEMES_TTL = 15 * 60 * 1000; // 15 minutes

async function formatAllDirectSchemes() {
  const activeList = await amfiImportService.getActiveSchemes() || [];
  const formatted = activeList.map(s => {
    const launchYearVal = s.launchYear ?? s.inceptionYear ?? null;
    const cachedAum = holdingsFallbackService._getCached(`aum_details_${s.schemeCode}`);
    const isAum = s.aumMetric === 'AUM' || (s.aumMetric == null && cachedAum?.aumMetric === 'AUM');
    const isAaum = s.aumMetric === 'AAUM' || (s.aumMetric == null && cachedAum?.aumMetric === 'AAUM');

    let cleanAum = null;
    let cleanAaum = null;
    let metric = s.aumMetric || cachedAum?.aumMetric || null;

    if (isAum) {
      cleanAum = (s.aumCr !== null && s.aumCr !== undefined && !isNaN(s.aumCr) && Number(s.aumCr) > 0)
        ? Number(s.aumCr)
        : ((s.aum !== null && s.aum !== undefined && !isNaN(s.aum) && Number(s.aum) > 0)
          ? Number(s.aum)
          : (cachedAum && typeof cachedAum.value === 'number' && cachedAum.value > 0 ? Number(cachedAum.value) : null));
      cleanAaum = s.aaumCr ?? cachedAum?.aaumCr ?? null;
      metric = 'AUM';
    } else if (isAaum) {
      cleanAaum = s.aaumCr ?? s.aumCr ?? s.aum ?? cachedAum?.aaumCr ?? cachedAum?.value ?? null;
      cleanAum = null; // NEVER copy AAUM into aum or aumCr!
      metric = 'AAUM';
    }

    const resolvedAmc = s.amc || s.fundHouse || s.family || resolveAmcName(s.schemeName);
    const { plan, option } = resolvePlanAndOption(s.schemeName);
    const isin = s.isinGrowth || s.isin || null;
    const canonicalKey = `${s.schemeCode}_${isin || 'NOISIN'}_${resolvedAmc.replace(/\s+/g, '')}_${plan}_${option}`;
    const classification = resolveSchemeClassification(s.schemeName, s.category);

    let displayName = s.schemeName;
    if (String(s.schemeCode) === '146951' || (s.schemeName && s.schemeName.includes('Bharat Consumption Fund') && !s.schemeName.includes('Series'))) {
      if (!displayName.includes('(Open-Ended)')) {
        displayName = displayName.replace('Bharat Consumption Fund', 'Bharat Consumption Fund (Open-Ended)');
      }
    }

    const primarySharpe = s.sharpeRatio ?? (s.sharpeRatio3Y !== undefined && s.sharpeRatio3Y !== null ? s.sharpeRatio3Y : (s.riskRatios?.['3Y']?.sharpe ?? s.riskRatios?.['All']?.sharpe ?? s.riskRatios?.['1Y']?.sharpe ?? null));
    const primarySortino = s.sortinoRatio ?? (s.sortinoRatio3Y !== undefined && s.sortinoRatio3Y !== null ? s.sortinoRatio3Y : (s.riskRatios?.['3Y']?.sortino ?? s.riskRatios?.['All']?.sortino ?? s.riskRatios?.['1Y']?.sortino ?? null));

    return {
      id: String(s.schemeCode),
      schemeCode: String(s.schemeCode),
      name: displayName,
      schemeName: displayName,
      rawSchemeName: s.schemeName,
      fundStructure: (String(s.schemeCode) === '146951' || displayName.includes('Open-Ended')) ? 'Open-Ended' : 'Open-Ended',
      amc: resolvedAmc,
      fundHouse: resolvedAmc,
      family: resolvedAmc,
      plan,
      planType: plan,
      option,
      isin,
      isinGrowth: isin,
      canonicalKey,
      category: s.category || 'Other',
      ...(classification ? {
        specifiedType: classification.specifiedType || classification.type,
        specifiedSub: classification.specifiedSub || classification.subType,
        type: classification.type,
        subType: classification.subType,
        subLabel: classification.subLabel,
        subCategoryLabel: classification.subLabel,
        parentCategory: classification.parentCategory,
        parentCategoryLabel: classification.parentCategoryLabel
      } : {}),
      nav: s.nav,
      currentPrice_or_nav: s.nav,
      navDate: s.navDate || s.date || 'Data Unavailable',
      asOfDate: s.navDate || s.date || null,
      navAsOfDate: s.navDate || s.date || null,
      aumAsOfDate: s.aumProvenance?.asOf || s.aumDate || null,
      performanceAsOfDate: s.navDate || s.date || null,
      aum: cleanAum,
      aumCr: cleanAum,
      aaumCr: cleanAaum,
      aumMetric: metric,
      indiaMfRank: s.indiaMfRank ?? null,
      indiaMfCategoryRank: s.indiaMfCategoryRank ?? null,
      indiaMfSubcategoryRank: s.indiaMfSubcategoryRank ?? null,
      indiaMfSectorRank: s.indiaMfSectorRank ?? null,
      globalMfRank: s.indiaMfRank ?? null,
      rank: s.indiaMfRank ?? null,
      overallRank: s.indiaMfRank ?? null,
      aumProvenance: s.aumProvenance || {
        value: cleanAum,
        aumCr: cleanAum,
        aaumCr: cleanAaum,
        aumMetric: metric,
        source: cleanAum ? 'Official AMC Factsheet / AMFI Disclosure' : (cleanAaum ? 'AMFI Scheme-Wise Disclosure' : null),
        status: cleanAum ? 'VERIFIED' : (cleanAaum ? 'AAUM_AVAILABLE' : 'UNAVAILABLE'),
        asOf: s.aumProvenance?.asOf || s.aumDate || null
      },
      oneWeekChangePct: s.oneWeekChangePct ?? null,
      oneMonthChangePct: s.oneMonthChangePct ?? null,
      threeMonthChangePct: s.threeMonthChangePct ?? null,
      sixMonthChangePct: s.sixMonthChangePct ?? null,
      oneYearChangePct: s.oneYearChangePct ?? null,
      threeYearCagr: s.threeYearCagr ?? null,
      fiveYearCagr: s.fiveYearCagr ?? null,
      inceptionCagr: s.inceptionCagr ?? null,
      returns: s.returns ?? null,
      sharpeRatio: primarySharpe,
      sortinoRatio: primarySortino,
      sharpeRatio3Y: s.sharpeRatio3Y ?? primarySharpe,
      sortinoRatio3Y: s.sortinoRatio3Y ?? primarySortino,
      sharpeRatioInception: s.sharpeRatioInception ?? s.sharpeRatio ?? null,
      sortinoRatioInception: s.sortinoRatioInception ?? s.sortinoRatio ?? null,
      riskRatios: {
        '1Y': {
          sharpe: s.riskRatios?.['1Y']?.sharpe ?? primarySharpe,
          sortino: s.riskRatios?.['1Y']?.sortino ?? primarySortino
        },
        '3Y': {
          sharpe: s.riskRatios?.['3Y']?.sharpe ?? s.sharpeRatio3Y ?? primarySharpe,
          sortino: s.riskRatios?.['3Y']?.sortino ?? s.sortinoRatio3Y ?? primarySortino
        },
        '5Y': {
          sharpe: s.riskRatios?.['5Y']?.sharpe ?? s.sharpeRatio5Y ?? primarySharpe,
          sortino: s.riskRatios?.['5Y']?.sortino ?? s.sortinoRatio5Y ?? primarySortino
        },
        'All': {
          sharpe: s.riskRatios?.['All']?.sharpe ?? s.sharpeRatioInception ?? primarySharpe,
          sortino: s.riskRatios?.['All']?.sortino ?? s.sortinoRatioInception ?? primarySortino
        }
      },
      launchDate: s.launchDate ?? null,
      launchYear: launchYearVal,
      inceptionYear: launchYearVal
    };
  });

  formatted.sort((a, b) => (Number(b.aum) || 0) - (Number(a.aum) || 0));
  if (formatted.length > 0) {
    allDirectSchemesCache = formatted;
    allDirectSchemesCacheTime = Date.now();
  }
  return formatted;
}

router.get('/all-direct-schemes', async (req, res) => {
  try {
    const now = Date.now();
    const isStaleFromBackfill = Boolean(amfiImportService.lastMetricsUpdateTime && allDirectSchemesCacheTime < amfiImportService.lastMetricsUpdateTime);
    const isFresh = allDirectSchemesCache && !isStaleFromBackfill && (now - allDirectSchemesCacheTime < DIRECT_SCHEMES_TTL);

    if (allDirectSchemesCache) {
      if (isFresh) {
        return res.json(allDirectSchemesCache);
      }

      // Stale-While-Revalidate in background
      if (!inFlightAllDirectSchemes) {
        inFlightAllDirectSchemes = formatAllDirectSchemes().catch(e => {
          console.warn('[all-direct-schemes] Background revalidation failed:', e.message);
        }).finally(() => {
          inFlightAllDirectSchemes = null;
        });
      }
      return res.json(allDirectSchemesCache);
    }

    if (inFlightAllDirectSchemes) {
      const data = await inFlightAllDirectSchemes;
      return res.json(data);
    }

    inFlightAllDirectSchemes = formatAllDirectSchemes();
    const formatted = await inFlightAllDirectSchemes;
    inFlightAllDirectSchemes = null;
    
    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch active direct schemes', details: err.message });
  }
});

let extraSchemesCache = null;
let extraSchemesCacheTime = 0;
const EXTRA_SCHEMES_TTL = 15 * 60 * 1000; // 15 minutes

router.get('/extra-schemes', async (req, res) => {
  try {
    if (extraSchemesCache && (Date.now() - extraSchemesCacheTime < EXTRA_SCHEMES_TTL)) {
      return res.json(extraSchemesCache);
    }

    const activeList = await amfiImportService.getActiveSchemes() || [];
    const activeByCode = new Map(activeList.map(item => [String(item.schemeCode || item.id), item]));

    const chunkSize = 10;
    const enriched = [];

    for (let i = 0; i < EXTRA_SCHEMES_REGISTRY.length; i += chunkSize) {
      const chunk = EXTRA_SCHEMES_REGISTRY.slice(i, i + chunkSize);
      const results = await Promise.all(chunk.map(async s => {
        const activeScheme = activeByCode.get(String(s.id));
        let assetSummary = null;
        try {
          assetSummary = await unifiedAssetService.getAssetSummary('mf', s.id, 'india');
        } catch (e) {
          console.warn(`[extra-schemes] getAssetSummary warning for ${s.id}:`, e.message);
        }
        const cachedAum = holdingsFallbackService._getCached(`aum_details_${s.id}`);
        const isAum = assetSummary?.aumMetric === 'AUM' || activeScheme?.aumMetric === 'AUM' || (assetSummary?.aumMetric == null && cachedAum?.aumMetric === 'AUM');
        const isAaum = !isAum && (assetSummary?.aumMetric === 'AAUM' || activeScheme?.aumMetric === 'AAUM' || cachedAum?.aumMetric === 'AAUM');

        let cleanAum = null;
        let cleanAaum = null;
        let metric = assetSummary?.aumMetric || activeScheme?.aumMetric || cachedAum?.aumMetric || null;

        if (isAum) {
          cleanAum = (assetSummary?.aumCr !== null && assetSummary?.aumCr !== undefined && !isNaN(assetSummary?.aumCr) && Number(assetSummary?.aumCr) > 0)
            ? Number(assetSummary.aumCr)
            : ((assetSummary?.aum !== null && !isNaN(assetSummary?.aum) && Number(assetSummary?.aum) > 0)
              ? Number(assetSummary.aum)
              : ((activeScheme?.aumCr !== null && activeScheme?.aumCr !== undefined && !isNaN(activeScheme?.aumCr) && Number(activeScheme?.aumCr) > 0)
                ? Number(activeScheme.aumCr)
                : ((activeScheme?.aum !== null && activeScheme?.aum !== undefined && !isNaN(activeScheme?.aum) && Number(activeScheme?.aum) > 0)
                  ? Number(activeScheme.aum)
                  : ((cachedAum && typeof cachedAum.value === 'number' && cachedAum.value > 0 ? Number(cachedAum.value) : null)))));
          cleanAaum = assetSummary?.aaumCr ?? activeScheme?.aaumCr ?? cachedAum?.aaumCr ?? null;
          metric = 'AUM';
        } else if (isAaum) {
          cleanAaum = assetSummary?.aaumCr ?? activeScheme?.aaumCr ?? assetSummary?.aumCr ?? assetSummary?.aum ?? cachedAum?.aaumCr ?? cachedAum?.value ?? null;
          cleanAum = null;
          metric = 'AAUM';
        }
        
        // Canonical scheme identity: authoritative name and AMC from assetSummary strictly prevail
        const resolvedName = assetSummary?.schemeName || assetSummary?.name || activeScheme?.schemeName || s.name;
        const resolvedAmc = assetSummary?.amc || assetSummary?.family || activeScheme?.amc || resolveAmcName(s.family || resolvedName);

        // Robust NAV resolution with fallback to activeScheme
        const resolvedNav = (assetSummary?.currentPrice_or_nav != null && !isNaN(assetSummary.currentPrice_or_nav) && Number(assetSummary.currentPrice_or_nav) > 0)
          ? Number(assetSummary.currentPrice_or_nav)
          : ((assetSummary?.nav != null && !isNaN(assetSummary.nav) && Number(assetSummary.nav) > 0)
            ? Number(assetSummary.nav)
            : ((activeScheme?.nav != null && !isNaN(activeScheme.nav) && Number(activeScheme.nav) > 0)
              ? Number(activeScheme.nav)
              : ((s.nav != null && !isNaN(s.nav) && Number(s.nav) > 0) ? Number(s.nav) : null)));

        const navDateVal = assetSummary?.navDate || assetSummary?.date || activeScheme?.navDate || activeScheme?.date || 'Data Unavailable';
        const aumDateVal = cleanAum ? (cachedAum?.asOf || assetSummary?.aumAsOf || activeScheme?.aumAsOfDate || null) : null;

        // Robust returns resolution with fallback to activeScheme
        const hasAssetReturns = assetSummary?.returns && Object.values(assetSummary.returns).some(v => v !== null && v !== undefined && !isNaN(v));
        const resolvedReturns = hasAssetReturns
          ? assetSummary.returns
          : (activeScheme?.returns || {
              '1D': activeScheme?.oneDayChangePct ?? null,
              '1W': activeScheme?.oneWeekChangePct ?? null,
              '1M': activeScheme?.oneMonthChangePct ?? null,
              '3M': activeScheme?.threeMonthChangePct ?? null,
              '6M': activeScheme?.sixMonthChangePct ?? null,
              '1Y': activeScheme?.oneYearChangePct ?? null,
              '3Y': activeScheme?.threeYearCagr ?? null,
              '5Y': activeScheme?.fiveYearCagr ?? null,
              'All': activeScheme?.inceptionCagr ?? null
            });

        const oneDayChangePct = assetSummary?.oneDayChangePct ?? activeScheme?.oneDayChangePct ?? resolvedReturns?.['1D'] ?? null;
        const oneWeekChangePct = assetSummary?.oneWeekChangePct ?? activeScheme?.oneWeekChangePct ?? resolvedReturns?.['1W'] ?? null;
        const oneMonthChangePct = assetSummary?.oneMonthChangePct ?? activeScheme?.oneMonthChangePct ?? resolvedReturns?.['1M'] ?? null;
        const threeMonthChangePct = assetSummary?.threeMonthChangePct ?? activeScheme?.threeMonthChangePct ?? resolvedReturns?.['3M'] ?? null;
        const sixMonthChangePct = assetSummary?.sixMonthChangePct ?? activeScheme?.sixMonthChangePct ?? resolvedReturns?.['6M'] ?? null;
        const oneYearChangePct = assetSummary?.oneYearChangePct ?? activeScheme?.oneYearChangePct ?? resolvedReturns?.['1Y'] ?? null;
        const threeYearCagr = assetSummary?.threeYearCagr ?? activeScheme?.threeYearCagr ?? resolvedReturns?.['3Y'] ?? null;
        const fiveYearCagr = assetSummary?.fiveYearCagr ?? activeScheme?.fiveYearCagr ?? resolvedReturns?.['5Y'] ?? null;
        const inceptionCagr = assetSummary?.inceptionCagr ?? activeScheme?.inceptionCagr ?? resolvedReturns?.['All'] ?? null;

        const sharpeRatio = assetSummary?.sharpeRatio ?? activeScheme?.sharpeRatio ?? null;
        const sortinoRatio = assetSummary?.sortinoRatio ?? activeScheme?.sortinoRatio ?? null;
        const sharpeRatio3Y = assetSummary?.sharpeRatio3Y ?? activeScheme?.sharpeRatio3Y ?? sharpeRatio;
        const sortinoRatio3Y = assetSummary?.sortinoRatio3Y ?? activeScheme?.sortinoRatio3Y ?? sortinoRatio;
        const riskRatios = assetSummary?.riskRatios || activeScheme?.riskRatios || (sharpeRatio != null ? {
          '1Y': { sharpe: sharpeRatio, sortino: sortinoRatio },
          '3Y': { sharpe: sharpeRatio3Y, sortino: sortinoRatio3Y },
          '5Y': { sharpe: sharpeRatio, sortino: sortinoRatio },
          'All': { sharpe: sharpeRatio, sortino: sortinoRatio }
        } : null);

        const classification = resolveSchemeClassification(resolvedName, s.sectorName);
        const resolvedType = s.specifiedType || classification?.type || 'equity';
        const resolvedSubType = s.specifiedSub || classification?.subType || 'other_equity';
        const resolvedParentCat = classification?.parentCategory || (resolvedType === 'elss' ? 'TAX SAVER' : resolvedType.toUpperCase());

        return {
          id: s.id,
          schemeCode: s.id,
          name: resolvedName,
          schemeName: resolvedName,
          amc: resolvedAmc,
          fundHouse: resolvedAmc,
          family: resolvedAmc,
          category: s.sectorName || assetSummary?.sector || activeScheme?.category || 'Mutual Funds',
          sectorName: s.sectorName || assetSummary?.sector || activeScheme?.category || 'Mutual Funds',
          specifiedType: resolvedType,
          specifiedSub: resolvedSubType,
          type: resolvedType,
          subType: resolvedSubType,
          subLabel: classification?.subLabel || s.sectorName,
          subCategoryLabel: classification?.subLabel || s.sectorName,
          parentCategory: resolvedParentCat,
          parentCategoryLabel: classification?.parentCategoryLabel || resolvedType,
          currency: 'INR',
          region: 'india',
          ...(assetSummary || {}),
          id: s.id,
          schemeCode: s.id,
          name: resolvedName,
          schemeName: resolvedName,
          amc: resolvedAmc,
          family: resolvedAmc,
          fundHouse: resolvedAmc,
          nav: resolvedNav,
          currentPrice_or_nav: resolvedNav,
          oneDayChangePct,
          oneWeekChangePct,
          oneMonthChangePct,
          threeMonthChangePct,
          sixMonthChangePct,
          oneYearChangePct,
          threeYearCagr,
          fiveYearCagr,
          inceptionCagr,
          returns: resolvedReturns,
          sharpeRatio,
          sortinoRatio,
          sharpeRatio3Y,
          sortinoRatio3Y,
          riskRatios,
          aum: cleanAum,
          aumCr: cleanAum,
          aaumCr: cleanAaum,
          aumMetric: metric,
          indiaMfRank: activeScheme?.indiaMfRank ?? assetSummary?.indiaMfRank ?? null,
          indiaMfCategoryRank: activeScheme?.indiaMfCategoryRank ?? assetSummary?.indiaMfCategoryRank ?? null,
          indiaMfSubcategoryRank: activeScheme?.indiaMfSubcategoryRank ?? assetSummary?.indiaMfSubcategoryRank ?? null,
          indiaMfSectorRank: activeScheme?.indiaMfSectorRank ?? assetSummary?.indiaMfSectorRank ?? null,
          globalMfRank: activeScheme?.indiaMfRank ?? assetSummary?.indiaMfRank ?? null,
          rank: activeScheme?.indiaMfRank ?? assetSummary?.indiaMfRank ?? null,
          overallRank: activeScheme?.indiaMfRank ?? assetSummary?.indiaMfRank ?? null,
          navDate: navDateVal,
          asOfDate: navDateVal,
          navAsOfDate: navDateVal,
          aumAsOfDate: aumDateVal,
          performanceAsOfDate: navDateVal
        };
      }));
      enriched.push(...results);
    }

    // Sort by AUM descending (largest funds first); null AUM goes to bottom
    enriched.sort((a, b) => (Number(b.aum) || 0) - (Number(a.aum) || 0));
    extraSchemesCache = enriched;
    extraSchemesCacheTime = Date.now();
    res.json(enriched);
  } catch (err) {
    console.error('Error fetching extra schemes:', err);
    res.status(500).json({ error: 'Failed to fetch extra schemes' });
  }
});

// Directory endpoint (alias for all-schemes)
router.get('/directory', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 20;
    const filters = {
      amc: req.query.amc || '',
      category: req.query.category || '',
      risk: req.query.risk || '',
      duration: req.query.duration || '',
      searchTerm: req.query.search || '',
      sortBy: req.query.sortBy || '',
      timeframe: req.query.timeframe || '1y'
    };
    const data = await allFundsDirectoryService.getAllSchemes(page, pageSize, filters);
    res.json(data);
  } catch (err) {
    console.error('Error fetching directory:', err);
    res.status(500).json({ error: 'Failed to fetch mutual funds directory' });
  }
});

// Sector breakdown endpoint (alias for sectors-overview)
router.get('/sector-breakdown', async (req, res) => {
  try {
    const payload = await getOrFetchSectorsOverview();
    res.json(payload);
  } catch (err) {
    console.error('Error fetching sector breakdown:', err);
    if (sectorsOverviewCache) {
      return res.json({ cached: true, fallback: true, ...sectorsOverviewCache });
    }
    res.status(500).json({ error: 'Failed to fetch sector breakdown', details: err.message });
  }
});

router.get('/all-schemes', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 20;
    const filters = {
      amc: req.query.amc || '',
      category: req.query.category || '',
      risk: req.query.risk || '',
      duration: req.query.duration || '',
      searchTerm: req.query.search || '',
      sortBy: req.query.sortBy || '',
      timeframe: req.query.timeframe || '1y'
    };
    const data = await allFundsDirectoryService.getAllSchemes(page, pageSize, filters);
    res.json(data);
  } catch (err) {
    console.error('Error fetching all schemes:', err);
    res.status(500).json({ error: 'Failed to fetch all schemes directory' });
  }
});

let allRankedFundsCache = null;
let allRankedFundsCacheTime = 0;
let inFlightAllRankedFunds = null;
const ALL_RANKED_FUNDS_TTL = 15 * 60 * 1000; // 15 minutes

async function fetchAndRankAllFunds() {
  const activeList = await amfiImportService.getActiveSchemes() || [];
  const ranked = indianMfRankingService.rankMutualFundsByAUM(activeList);
  if (ranked && ranked.length > 0) {
    allRankedFundsCache = ranked;
    allRankedFundsCacheTime = Date.now();
  }
  return ranked;
}

router.get('/all-ranked-funds', async (req, res) => {
  try {
    const now = Date.now();
    const isFresh = allRankedFundsCache && (now - allRankedFundsCacheTime < ALL_RANKED_FUNDS_TTL);

    if (allRankedFundsCache) {
      if (isFresh) {
        return res.json(allRankedFundsCache);
      }

      // Stale-While-Revalidate in background
      if (!inFlightAllRankedFunds) {
        inFlightAllRankedFunds = fetchAndRankAllFunds().catch(e => {
          console.warn('[all-ranked-funds] Background revalidation failed:', e.message);
        }).finally(() => {
          inFlightAllRankedFunds = null;
        });
      }
      return res.json(allRankedFundsCache);
    }

    if (inFlightAllRankedFunds) {
      const data = await inFlightAllRankedFunds;
      return res.json(data);
    }

    inFlightAllRankedFunds = fetchAndRankAllFunds();
    const ranked = await inFlightAllRankedFunds;
    inFlightAllRankedFunds = null;

    res.json(ranked);
  } catch (err) {
    console.error('Error fetching all ranked funds:', err);
    res.status(500).json({ error: 'Failed to fetch all ranked funds', details: err.message });
  }
});

export default router;
