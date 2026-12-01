import {fixtureERPNext} from './erpnext-fixture.mjs';

// A stateful, offline REST peer: unique posting keys, draft creation and native submission.
export function fixtureERPNextPosting() {
  const f=fixtureERPNext(),documents=new Map(),writes=[],control={unique:true,loseSubmit:false,changeAmount:false,failMetadata:false,onCreate:null};
  const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
  const transport=async(input,init={})=>{
    const url=new URL(input),path=decodeURIComponent(url.pathname),method=init.method||'GET';
    if(path==='/api/method/frappe.desk.form.load.getdoctype' && control.failMetadata)throw new Error('Synthetic metadata unavailable');
    if(path==='/api/method/frappe.desk.form.load.getdoctype')return json({docs:[{name:url.searchParams.get('doctype'),fields:[
      {fieldname:'custom_opentin_posting_key',fieldtype:'Data',unique:control.unique?1:0,no_copy:1,set_only_once:1},
      {fieldname:'custom_opentin_payload_hash',fieldtype:'Data',no_copy:1,set_only_once:1}]}]});
    const match=path.match(/^\/api\/resource\/(Sales Invoice|Purchase Invoice|Journal Entry)(?:\/(.+))?$/);
    if(method==='GET'&&match&&match[2]){
      const row=documents.get(match[2]);if(row)return json({data:structuredClone(row)});
    }
    if(method==='GET'&&match&&!match[2]&&url.searchParams.get('filters')?.includes('custom_opentin_posting_key')){
      const filters=JSON.parse(url.searchParams.get('filters'));
      return json({data:[...documents.values()].filter(row=>row.doctype===match[1]&&filters.every(([key,operator,value])=>operator==='='&&row[key]===value)).map(row=>({name:row.name}))});
    }
    if(method==='POST'){
      const body=JSON.parse(init.body);writes.push({path,body});
      if(match&&!match[2]){
        if([...documents.values()].some(row=>row.doctype===match[1]&&row.custom_opentin_posting_key===body.custom_opentin_posting_key))return json({exc_type:'DuplicateEntryError'},409);
        const row={...structuredClone(body),name:'LOCAL-'+(documents.size+1),modified:'2026-11-30 12:00:00.000000'};
        if(row.doctype==='Journal Entry'){
          row.total_debit=row.accounts.reduce((sum,line)=>sum+line.debit_in_account_currency,0);
          row.total_credit=row.accounts.reduce((sum,line)=>sum+line.credit_in_account_currency,0);
        }else row.grand_total=row.items.reduce((sum,line)=>sum+line.qty*line.rate,0)+row.taxes.reduce((sum,line)=>sum+line.tax_amount,0);
        if(control.changeAmount)row.accounts[0].debit_in_account_currency+=1;
        documents.set(row.name,row);await control.onCreate?.();return json({data:structuredClone(row)});
      }
      if(path==='/api/method/frappe.client.submit'){
        const row=documents.get(body.doc.name);
        if(!row||row.docstatus!==0)return json({exc_type:'DocstatusTransitionError'},409);
        row.docstatus=1;
        if(control.loseSubmit)throw new Error('Synthetic response lost after commit');
        return json({message:structuredClone(row)});
      }
      throw new Error('Unexpected synthetic ERPNext mutation');
    }
    return f.transport(input,init);
  };
  return {...f,documents,writes,control,transport,options:{...f.options,erpnextTransport:transport}};
}
