const hubspot = require('@hubspot/api-client');
const delay = (ms) => new Promise(r => setTimeout(r, 15));

const PRIORITY = [
  'Enterprise Lender',
  'High Volume Broker',
  'Regional Lender',
  'Small Team',
  'Single Seat',
  'TBD',
];

const toArray = (v) =>
  !v ? [] :
  Array.isArray(v) ? v :
  String(v).split(/[;,]/).map(s => s.trim()).filter(Boolean);

const pickByPriority = (arr) => {
  const uniq = Array.from(new Set(arr.filter(Boolean)));
  for (const p of PRIORITY) if (uniq.includes(p)) return p;
  return null;
};

// discover the custom object type id (cache once per run)
async function getStripeObjectTypeId(hs) {
  const schemas = await hs.crm.schemas.coreApi.getAll();
  const stripeSchema = schemas.results.find(
    s => s.fullyQualifiedName === 'p8314473_stripe_customers' || s.name === 'stripe_customers'
  );
  if (!stripeSchema) throw new Error('Stripe custom object schema not found.');
  return { typeId: stripeSchema.objectTypeId, fqn: stripeSchema.fullyQualifiedName };
}

exports.main = async (event, callback) => {
  const out   = { decided_persona: '', source: '', changed: 'false', match_method: '', matched_sc_id: '' };
  const steps = [];

  try {
    const hs = new hubspot.Client({ accessToken: (process.env.hsApiKey || '').trim() });
    const f  = event.inputFields || {};

    // Inputs
    const contactId       = String(f.contact_id || '').trim();
    const currentPersona  = (String(f.contact_customer_persona || '').trim()) || null;

    const stripeId        = String(f.contact_stripe_customer_id || '').trim(); // T1
    const bonzoGroupId    = String(f.contact_bonzo_group_id || '').trim();     // T2
    const bonzoParentId   = String(f.contact_bonzo_parent_id || '').trim();    // T2 (parent > group)
    const companyId       = String(f.primary_company_id || '').trim();         // T3 + T4 scope
    const mmiUserId       = String(f.contact_user_id || '').trim();            // T4 gate

    if (!contactId) return callback({ error: 'Missing contact_id' });

    const effectiveBonzoId = bonzoParentId || bonzoGroupId || null; // parent overrides group

    steps.push(
      `contactId=${contactId}`,
      `current_persona=${currentPersona || '∅'}`,
      `stripe_customer_id=${stripeId || '∅'}`,
      `bonzo_group_id=${bonzoGroupId || '∅'}`,
      `bonzo_parent_id=${bonzoParentId || '∅'}`,
      `effective_bonzo_id=${effectiveBonzoId || '∅'}`,
      `primary_company_id=${companyId || '∅'}`,
      `mmi_user_id=${mmiUserId || '∅'}`
    );

    let decided = null;
    let source  = '';

    // ===== TIER 1: Direct Stripe match (search by property) =====
    if (stripeId) {
      steps.push('tier1:start');
      const req = {
        filterGroups: [{ filters: [{ propertyName: 'stripe_customer_id', operator: 'EQ', value: stripeId }] }],
        properties: ['customer_persona'],
        limit: 1
      };
      const res = await hs.crm.objects.searchApi.doSearch('p8314473_stripe_customers', req);
      const row = res?.results?.[0];
      const persona = row?.properties?.customer_persona || null;

      out.match_method  = 'property_search';
      out.matched_sc_id = row?.id || '';

      steps.push(`tier1:row=${row?.id || '∅'} persona=${persona || '∅'}`);

      if (persona) {
        decided = persona;
        source  = 'tier1';
        steps.push(`tier1:DECIDED=${decided}`);
      } else {
        steps.push('tier1:no persona found');
      }
    } else {
      steps.push('tier1:skipped (no stripe_customer_id)');
    }

 // ===== TIER 2: Bonzo org match (GROUP first, then PARENT; single persona only) =====
if (!decided && (bonzoGroupId || bonzoParentId)) {
  steps.push('tier2:start (group → parent, single persona match)');

  // ✅ Inline arrow function (HubSpot-safe)
  const findPersonaByBonzoId = async (bonzoId, label) => {
    const req = {
      filterGroups: [
        { filters: [{ propertyName: 'bonzo_id', operator: 'EQ', value: bonzoId }] }
      ],
      properties: ['customer_persona'],
      limit: 1
    };
    const res = await hs.crm.objects.searchApi.doSearch('p8314473_stripe_customers', req);
    const persona = res?.results?.[0]?.properties?.customer_persona || null;
    steps.push(`tier2:${label}:bonzoId=${bonzoId} persona=${persona || '∅'}`);
    return persona;
  };

  // 2A) Try GROUP first
  if (bonzoGroupId) {
    const persona = await findPersonaByBonzoId(bonzoGroupId, 'group');
    if (persona) {
      decided = persona;
      source = 'tier2_bonzo_group_match';
      steps.push(`tier2(group):DECIDED=${decided}`);
    } else {
      steps.push('tier2(group):no match');
    }
  } else {
    steps.push('tier2(group):skipped (no bonzo_group_id)');
  }

  // 2B) If still not decided, try PARENT
  if (!decided && bonzoParentId) {
    const persona = await findPersonaByBonzoId(bonzoParentId, 'parent');
    if (persona) {
      decided = persona;
      source = 'tier2_bonzo_parent_match';
      steps.push(`tier2(parent):DECIDED=${decided}`);
    } else {
      steps.push('tier2(parent):no match');
    }
  } else if (!decided) {
    steps.push('tier2(parent):skipped (no bonzo_parent_id)');
  }

} else if (!decided) {
  steps.push('tier2:skipped (no bonzo ids present)');
}

    // ===== TIER 3: Company single-persona fallback =====
    if (!decided && companyId) {
      steps.push('tier3:start');
      const co = await hs.crm.objects.basicApi.getById('companies', companyId, ['customer_persona']);
      const vals = toArray(co?.properties?.customer_persona);
      const uniq = Array.from(new Set(vals));
      steps.push(`tier3:company_personas=[${uniq.join(',') || '∅'}]`);
      if (uniq.length === 1) {
        decided = uniq[0];
        source  = 'tier3_company_single';
        steps.push(`tier3:DECIDED=${decided}`);
      } else {
        steps.push('tier3:not single; skip');
      }
    } else if (!decided) {
      steps.push('tier3:skipped (no primary_company_id)');
    }

    // ===== TIER 4: MMI (company-scoped via Associations v4) =====
    if (!decided && mmiUserId && companyId) {
      steps.push('tier4:start (company-scoped v4)');
      // resolve custom object identifiers
      const { typeId: STRIPE_TYPE_ID } = await getStripeObjectTypeId(hs);
      steps.push(`tier4:stripe_type_id=${STRIPE_TYPE_ID}`);

      // list associated Stripe Customers via v4
      const assocV4 = hs.crm.associations.v4.basicApi;
      const page = await assocV4.getPage('companies', companyId, STRIPE_TYPE_ID, undefined, 200);
      const links = page?.results || [];
      const scIds = links.map(x => x.toObjectId);
      steps.push(`tier4:company_sc_links=${scIds.length}`);

      // read each SC for persona + platforms
      const mmiPersonas = [];
      for (const scId of scIds) {
        const sc = await hs.crm.objects.basicApi.getById(STRIPE_TYPE_ID, scId, ['customer_persona', 'active_platforms']);
        const persona = sc?.properties?.customer_persona || null;
        const tokens = toArray(sc?.properties?.active_platforms).map(x => String(x).toUpperCase());
        steps.push(`tier4:scan_sc=${scId}: platforms=[${tokens.join('|')||'∅'}] persona=${persona||'∅'}`);
        if (persona && tokens.includes('MMI')) mmiPersonas.push(persona);
        await delay(10);
      }
      steps.push(`tier4:mmi_personas=${mmiPersonas.length}`);

      if (mmiPersonas.length) {
        const top = pickByPriority(mmiPersonas);
        if (top) {
          decided = top;
          source  = 'tier4_mmi_priority_company_v4';
          steps.push(`tier4:DECIDED=${decided}`);
        } else {
          steps.push('tier4:no persona matched priority');
        }
      } else {
        steps.push('tier4:no company MMI personas');
      }
    } else if (!decided) {
      if (!mmiUserId) steps.push('tier4:skipped (no mmi_user_id)');
      else steps.push('tier4:skipped (no primary_company_id)');
    }
// ===================== TIER 5: Bonzo catch-all (company-scoped via Associations v4) =====================
if (!decided && companyId) {
  const bonzoUserId = String(f.contact_bonzo_id || '').trim();  // gate only
  if (bonzoUserId) {
    steps.push('tier5:start (company-scoped v4, bonzo user present)');
    const { typeId: STRIPE_TYPE_ID } = await getStripeObjectTypeId(hs);
    const assocV4 = hs.crm.associations.v4.basicApi;

    // Company -> Stripe Customers (v4)
    const page  = await assocV4.getPage('companies', companyId, STRIPE_TYPE_ID, undefined, 200);
    const links = page?.results || [];
    const scIds = links.map(x => x.toObjectId);
    steps.push(`tier5:company_sc_links=${scIds.length}`);

    // Collect personas where platform includes Bonzo
    const bonzoPersonas = [];
    for (const scId of scIds) {
      const sc = await hs.crm.objects.basicApi.getById(
        STRIPE_TYPE_ID,
        scId,
        ['customer_persona', 'active_platforms']
      );
      const persona = sc?.properties?.customer_persona || null;
      const tokens  = toArray(sc?.properties?.active_platforms).map(x => String(x).toUpperCase());
      steps.push(`tier5:scan_sc=${scId}: platforms=[${tokens.join('|')||'∅'}] persona=${persona||'∅'}`);
      if (persona && tokens.includes('BONZO')) bonzoPersonas.push(persona);
      await delay(10);
    }

    steps.push(`tier5:bonzo_personas=${bonzoPersonas.length}`);

    if (bonzoPersonas.length) {
      const top = pickByPriority(bonzoPersonas);
      if (top) {
        decided = top;
        source  = 'tier5_bonzo_priority_company_v4';
        steps.push(`tier5:DECIDED=${decided}`);
      } else {
        steps.push('tier5:no persona matched priority');
      }
    } else {
      steps.push('tier5:no company Bonzo personas');
    }
  } else {
    steps.push('tier5:skipped (no bonzo_user_id on contact)');
  }
} else if (!decided) {
  steps.push('tier5:skipped (no primary_company_id)');
}    
// ===================== FINALIZER (no in-code write) =====================
out.decided_persona = decided || '';
out.current_persona = currentPersona || '';
out.source = source || '';
out.should_update = decided && decided !== currentPersona ? 'true' : 'false';
out.no_decision = decided ? 'false' : 'true';

return callback({
  outputFields: {
    ...out,
    debug_log: steps.join(' | ')
  }
});

} catch (err) {
  const msg = err?.response?.body?.message || err.message || String(err);
  return callback({ error: msg, debug_log: steps.join(' | ') });
}
}; // closes: exports.main = async (event, callback) => { ...