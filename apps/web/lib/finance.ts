import { money } from '@/lib/model';
import { supabase } from '@/lib/supabase';

export type FinanceFilter = 'open' | 'overdue' | 'paid' | 'all';

export const pageSize=20;
export const paymentMethods = {
  pix:'Pix',cash:'Dinheiro',credit_card:'Cartão de crédito',debit_card:'Cartão de débito',
  transfer:'Transferência',boleto:'Boleto',other:'Outro',
};
const decimalAmount = new Intl.NumberFormat('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2,useGrouping:false});
export const brl = (cents:number) => money.format(cents/100);
export const asInput = (cents:number) => decimalAmount.format(cents/100);
export const dateLabel = (value:string) => value.split('-').reverse().join('/');
export function toCents(input:string, allowNegative=false) {
  const source=input.trim();
  const grouped=/^-?\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(source);
  const ungrouped=grouped ? source.replaceAll('.','') : source;
  const formatted=ungrouped.replace(',','.');
  if (!/^-?\d{1,10}(\.\d{1,2})?$/.test(formatted) || (!allowNegative && formatted.startsWith('-')))
    throw new Error('Informe um valor em reais com até duas casas decimais.');
  const [whole, cents=''] = formatted.replace(/^-/,'').split('.');
  return (Number(whole)*100+Number(cents.padEnd(2,'0')))*(formatted.startsWith('-')?-1:1);
}
export const methodLabel=(method:string)=> paymentMethods[method as keyof typeof paymentMethods] ?? method;

export async function financeRpc<T>(name:string,args:Record<string,unknown>) {
  if (!supabase) throw new Error('Conecte o Supabase para usar o financeiro.');
  const result=await supabase.rpc(name,args);
  if (result.error) throw new Error(result.error.message);
  return result.data as T;
}
