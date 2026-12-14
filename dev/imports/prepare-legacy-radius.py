#!/usr/bin/env python3
"""Prepare private CSV inputs for a dev-only NDM import. No database writes."""
import argparse, collections, csv, datetime as dt, hashlib, json, os
from pathlib import Path

BATCH = 'legacy-radius-33223-20261214-v1'
ORG = 'a7030f40-e681-4c86-9bbb-0d3a538b67d7'

def uid(key):
    h = hashlib.sha256((BATCH + ':' + key).encode()).hexdigest()
    return f'{h[:8]}-{h[8:12]}-4{h[13:16]}-8{h[17:20]}-{h[20:32]}'

def timestamp(value):
    if not value:
        return None
    value = value.strip()
    try:
        parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        parsed = dt.datetime.strptime(value, '%Y-%m-%d %H:%M:%S.%f %z')
    if parsed.tzinfo is None:
        raise ValueError('An offset is required; do not guess a legacy timestamp timezone')
    return parsed.astimezone(dt.timezone.utc).isoformat()

def optional_json(value):
    return json.loads(value) if value else None

def prepare(folder):
    roles, hashes = {}, []
    for file in [Path(folder) / f'{n:02}.csv' for n in range(1, 7)]:
        with file.open(encoding='utf-8-sig', newline='') as stream:
            reader = csv.DictReader(stream)
            fields, rows = set(reader.fieldnames or []), list(reader)
        role = ('complete' if 'raw_legacy_reference_id' in fields else
                'radius' if 'legacy_capture_id' in fields else
                'growers' if 'demo_wallet' in fields else
                'sessions' if 'originating_wallet_registration_id' in fields else
                'related' if 'record_type' in fields else None)
        if role:
            assert role not in roles, f'Duplicate {role} CSV'
            roles[role] = rows
            hashes.append({'file':file.name,'sha256':hashlib.sha256(file.read_bytes()).hexdigest(),'role':role,'rows':len(rows)})
    assert set(roles) == {'complete','radius','growers','sessions','related'}, 'Missing required CSV role'
    source = roles['complete']
    assert source and len({r['raw_capture_id'] for r in source}) == len(source)
    assert len({r['legacy_capture_id'] for r in source}) == len(source)
    radius = {r['raw_capture_id']:r for r in roles['radius']}
    assert '33223' in {r['legacy_capture_id'] for r in radius.values()}, 'Anchor absent'
    assert set(radius).issubset({r['raw_capture_id'] for r in source})
    for r in radius.values():
        assert float(r['distance_m']) <= 100.0001 and r['inside_100m'] == 'true'
    related = collections.defaultdict(dict)
    for r in roles['related']:
        assert r['source_id'] not in related[r['record_type']]
        related[r['record_type']][r['source_id']] = json.loads(r['record'])
    old_sessions = {r['session_id']:r for r in roles['sessions']}
    old_growers = {r['legacy_planter_id']:r for r in roles['growers']}
    groups, by_grower = collections.defaultdict(list), collections.defaultdict(list)
    attrs = collections.defaultdict(list)
    for r in related['tree_attribute'].values():
        attrs[str(r['tree_id'])].append({'key':r['key'],'value':r['value']})
    captures = []
    for index, r in enumerate(sorted(source,key=lambda r:int(r['legacy_capture_id']))):
        assert r['raw_legacy_reference_id'] == r['legacy_capture_id']
        assert r['legacy_planter_id'] in old_growers and r['session_id'] in old_sessions
        if r['raw_capture_id'] in radius:
            for field in ['legacy_capture_id','raw_capture_id','session_id','field_captured_at','raw_status']:
                assert r[field] == radius[r['raw_capture_id']][field], f'Conflicting CSV snapshots: {field}'
        status = r['raw_status']
        assert status in ['approved','rejected','unprocessed']
        lat,lon = float(r['geometry_lat'] or r['raw_lat']),float(r['geometry_lon'] or r['raw_lon'])
        raw_lat,raw_lon = float(r['raw_lat']),float(r['raw_lon'])
        assert -90<=lat<=90 and -180<=lon<=180 and -90<=raw_lat<=90 and -180<=raw_lon<=180
        captured,created = timestamp(r['field_captured_at']),timestamp(r['field_created_at'])
        assert captured and created and captured<=created
        source_session = old_sessions[r['session_id']]
        group = r['session_id']+':'+r['legacy_planter_id']
        accuracy = float(r['gps_accuracy']) if r['gps_accuracy'] else None
        metadata = {'import_batch':BATCH,'data_origin':'legacy_csv_sample','dev_only':True,
          'source_legacy_capture_id':r['legacy_capture_id'],'source_legacy_capture_uuid':r['legacy_capture_uuid'],
          'source_raw_capture_id':r['raw_capture_id'],'source_session_id':r['session_id'],
          'source_gps_accuracy':r['gps_accuracy'] or None,
          'source_session_organization_id':source_session['source_organization_id'] or None,
          'source_session_organization_name':source_session['source_organization_name'] or None,
          'source_session_segment_id':r['session_segment_id'] or None,
          'source_legacy_planter_id':r['legacy_planter_id'],'source_organization_id':r['legacy_organization_id'] or None,
          'source_legacy_review':{k:r[k] for k in ['active','verified','approved','legacy_status','rejection_reason','legacy_time_created','legacy_time_updated']},
          'source_extra_attributes':optional_json(r['raw_extra_attributes']),
          'source_domain_specific_data':optional_json(r['domain_specific_data']),
          'source_tree_attributes':attrs[r['legacy_capture_id']],
          'inside_100m':r['raw_capture_id'] in radius,
          'distance_m':float(r['distance_m']) if r['distance_m'] else None,
          'session_start_inferred_from_capture':True,'session_kind':'legacy_upload_batch_not_confirmed_tracking_session',
          'physical_tree_identity':'unknown'}
        row={'id':uid('capture:'+r['raw_capture_id']),'reference_id':-814140000000-index,
          'source_key':r['raw_capture_id'],'image_url':r['image_url'] or r['raw_image_url'],
          'raw_image_url':r['raw_image_url'],'lat':lat,'lon':lon,'raw_lat':raw_lat,'raw_lon':raw_lon,
          'gps_accuracy':accuracy if accuracy is not None and accuracy>=0 else None,
          'processed_gps_accuracy':int(accuracy) if accuracy is not None and 0<=accuracy<=32767 and accuracy.is_integer() else None,
          'note':r['note'] or None,'status':status,'source_rejection_reason':r['rejection_reason'] or None,
          'session_id':uid('session:'+group),'grower_id':uid('grower:'+r['legacy_planter_id']),
          'device_id':uid('device:'+source_session['device_configuration_id']),
          'captured_at':captured,'created_at':created,'metadata':metadata}
        assert row['image_url'].startswith('https://') and row['raw_image_url'].startswith('https://')
        captures.append(row);groups[group].append(row);by_grower[r['legacy_planter_id']].append(row)
    devices=[]
    for key in sorted({s['device_configuration_id'] for s in old_sessions.values()}):
        r=related['device_configuration'][key]
        devices.append({'id':uid('device:'+key),'source_id':key,'device_identifier':'legacy-demo-'+uid('device:'+key),
          'app_build':r.get('app_build') or 'unknown','app_version':r.get('app_version') or 'unknown',
          'os_version':r.get('os_version') or 'unknown','logged_at':timestamp(r.get('logged_at')) or min(c['created_at'] for c in captures)})
    growers, wallets, sessions = [], {}, []
    for key, rows in sorted(by_grower.items(),key=lambda pair:int(pair[0])):
        registration_dates=[]
        for r in source:
            if r['legacy_planter_id']==key:
                old=old_sessions[r['session_id']]
                w=related['wallet_registration'][old['originating_wallet_registration_id']]
                if w.get('registered_at'):registration_dates.append(timestamp(w['registered_at']))
        observed=min(r['captured_at'] for r in rows)
        growers.append({'id':uid('grower:'+key),'source_id':key,'first_name':'Legacy grower '+key,'last_name':'Sample',
          'wallet':BATCH+':grower:'+key,'registered_at':min(registration_dates) if registration_dates else observed,
          'registration_provenance':'source wallet registration' if registration_dates else 'earliest observation fallback',
          'lat':rows[0]['lat'],'lon':rows[0]['lon']})
    for key, rows in sorted(groups.items()):
        sid,gid=key.split(':');old=old_sessions[sid];w=related['wallet_registration'][old['originating_wallet_registration_id']]
        wallet_id=uid('wallet:'+w['id']+':'+gid)
        wallets[wallet_id]={'id':wallet_id,'grower_id':uid('grower:'+gid),'first_name':'Legacy grower '+gid,'last_name':'Sample',
          'wallet':BATCH+':grower:'+gid,'lat':w['lat'],'lon':w['lon'],
          'registered_at':timestamp(w['registered_at']),'source_id':w['id'],'source_grower_account_id':w['grower_account_id']}
        for row in rows:
            row['metadata']['source_registration_id']=w['id']
            row['metadata']['source_grower_account_id']=w['grower_account_id']
        sessions.append({'id':uid('session:'+key),'source_id':sid,'grower_id':uid('grower:'+gid),
          'device_id':uid('device:'+old['device_configuration_id']),'wallet_id':wallet_id,
          'wallet':BATCH+':grower:'+gid,'start_at':min(r['captured_at'] for r in rows),
          'end_at':max(r['captured_at'] for r in rows),'created_at':timestamp(old['created_at']),
          'processed_at':timestamp(old['processed_at']),'re_tracking':None if old['re_tracking']=='' else old['re_tracking']=='true',
          'source':old,'captures':len(rows)})
    for old in old_sessions.values():
        count=sum(1 for r in captures if r['metadata']['source_session_id']==old['session_id'])
        assert count==int(old['full_session_capture_count']), 'Truncated full-session CSV'
    return {'batch':BATCH,'organization_id':ORG,'project_id':uid('project'),
      'project_name':'Legacy sample · Tree 33223','project_code':'LEGACY-33223-SAMPLE',
      'files':hashes,'growers':growers,'devices':devices,'wallets':list(wallets.values()),'sessions':sessions,'captures':captures,
      'source_organizations':list(related['organization'].values()),
      'stats':{'captures':len(captures),'within_radius':len(radius),'growers':len(growers),'source_sessions':len(old_sessions),
       'imported_grower_batches':len(sessions),'devices':len(devices),'wallets':len(wallets),
       'statuses':dict(collections.Counter(r['status'] for r in captures))}}

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('csv_folder');parser.add_argument('private_output_json')
    args=parser.parse_args();data=prepare(args.csv_folder);out=Path(args.private_output_json)
    out.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    fd=os.open(out,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as stream:json.dump(data,stream,separators=(',',':'))
    os.chmod(out,0o600)
    print(json.dumps(data['stats']))
