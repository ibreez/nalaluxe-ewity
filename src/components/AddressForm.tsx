import React, { useState, useEffect } from 'react';
import { Combobox, ComboboxInput, ComboboxOptions, ComboboxOption, ComboboxButton, Transition } from '@headlessui/react';
import { MapPin, Phone, User, Home, Ship, MessageSquare, Check, ChevronDown } from 'lucide-react';
import { MALDIVES_ISLANDS } from '../constants/islands';
import { motion } from 'motion/react';
import { Fragment } from 'react';

export interface AddressData {
  fullName: string;
  phoneNumber: string;
  streetAddress: string;
  island: string;
  boatName?: string;
  message?: string;
}

interface AddressFormProps {
  initialData?: AddressData;
  onChange: (data: AddressData) => void;
  isLoading?: boolean;
}

export default function AddressForm({ initialData, onChange, isLoading }: AddressFormProps) {
  const [formData, setFormData] = useState<AddressData>(initialData || {
    fullName: '',
    phoneNumber: '',
    streetAddress: '',
    island: '',
    boatName: '',
    message: ''
  });

  const [query, setQuery] = useState('');

  const filteredIslands = query === ''
    ? MALDIVES_ISLANDS
    : MALDIVES_ISLANDS.filter((island) =>
        island.toLowerCase().replace(/\s+/g, '').includes(query.toLowerCase().replace(/\s+/g, ''))
      );

  useEffect(() => {
    if (initialData) {
      setFormData(initialData);
    }
  }, [initialData]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    const updated = { ...formData, [name]: value };
    setFormData(updated);
    onChange(updated);
  };

  const handleIslandChange = (value: string) => {
    const updated = { ...formData, island: value };
    setFormData(updated);
    onChange(updated);
  };

  const isPhoneValid = (phone: string) => {
    return /^\d{7}$/.test(phone);
  };

  if (isLoading) {
    return (
      <div className="space-y-8 animate-pulse">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div key={i} className="h-20 bg-luxury-sand/10 rounded-2xl"></div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-16">
      {/* Personal Information Section */}
      <section className="space-y-10">
        <div className="flex items-center space-x-4 border-b border-luxury-ink/5 pb-6">
          <div className="p-3 bg-luxury-sand/10 rounded-xl">
            <User size={20} className="text-luxury-ink" strokeWidth={1.2} />
          </div>
          <h3 className="text-[11px] font-bold uppercase tracking-[0.3em] text-luxury-ink">Personal Information</h3>
        </div>
        
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          {/* Full Name */}
          <div className="relative group">
            <label className="absolute left-6 -top-2.5 px-2 bg-luxury-bg text-[10px] font-bold uppercase tracking-[0.2em] text-luxury-ink/40 transition-all group-focus-within:text-luxury-ink z-10">
              Full Name
            </label>
            <div className="relative">
              <User className="absolute left-6 top-1/2 -translate-y-1/2 text-luxury-ink/20" size={18} strokeWidth={1.2} />
              <input
                type="text"
                name="fullName"
                value={formData.fullName}
                onChange={handleChange}
                placeholder="e.g., Ahmed Mohamed"
                className="w-full pl-14 pr-6 py-5 rounded-2xl border border-luxury-ink/5 bg-white text-[13px] font-bold text-luxury-ink focus:outline-none focus:border-luxury-ink/20 focus:ring-1 focus:ring-luxury-ink/5 transition-all placeholder:text-luxury-ink/20 placeholder:font-normal focus:placeholder:opacity-0 placeholder:transition-opacity shadow-sm"
              />
            </div>
          </div>

          {/* Phone Number */}
          <div className="relative group">
            <label className="absolute left-6 -top-2.5 px-2 bg-luxury-bg text-[10px] font-bold uppercase tracking-[0.2em] text-luxury-ink/40 transition-all group-focus-within:text-luxury-ink z-10">
              Contact Number
            </label>
            <div className="relative">
              <Phone className="absolute left-6 top-1/2 -translate-y-1/2 text-luxury-ink/20" size={18} strokeWidth={1.2} />
              <input
                type="tel"
                name="phoneNumber"
                value={formData.phoneNumber}
                onChange={handleChange}
                placeholder="e.g., 7771234"
                className={`w-full pl-14 pr-6 py-5 rounded-2xl border bg-white text-[13px] font-bold text-luxury-ink focus:outline-none focus:border-luxury-ink/20 focus:ring-1 focus:ring-luxury-ink/5 transition-all placeholder:text-luxury-ink/20 placeholder:font-normal focus:placeholder:opacity-0 placeholder:transition-opacity shadow-sm ${
                  formData.phoneNumber && !isPhoneValid(formData.phoneNumber) ? 'border-luxury-gold/20 bg-luxury-gold/5' : 
                  formData.phoneNumber && isPhoneValid(formData.phoneNumber) ? 'border-luxury-ink/10' : 'border-luxury-ink/5'
                }`}
              />
            </div>
          </div>
        </div>
      </section>

      {/* Delivery Details Section */}
      <section className="space-y-10">
        <div className="flex items-center space-x-4 border-b border-luxury-ink/5 pb-6">
          <div className="p-3 bg-luxury-sand/10 rounded-xl">
            <MapPin size={20} className="text-luxury-ink" strokeWidth={1.2} />
          </div>
          <h3 className="text-[11px] font-bold uppercase tracking-[0.3em] text-luxury-ink">Delivery Details</h3>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          {/* Street Address */}
          <div className="relative group md:col-span-2">
            <label className="absolute left-6 -top-2.5 px-2 bg-luxury-bg text-[10px] font-bold uppercase tracking-[0.2em] text-luxury-ink/40 transition-all group-focus-within:text-luxury-ink z-10">
              Street Address / House Name
            </label>
            <div className="relative">
              <Home className="absolute left-6 top-1/2 -translate-y-1/2 text-luxury-ink/20" size={18} strokeWidth={1.2} />
              <input
                type="text"
                name="streetAddress"
                value={formData.streetAddress}
                onChange={handleChange}
                placeholder="e.g., M. Orchid, Orchid Magu"
                className="w-full pl-14 pr-6 py-5 rounded-2xl border border-luxury-ink/5 bg-white text-[13px] font-bold text-luxury-ink focus:outline-none focus:border-luxury-ink/20 focus:ring-1 focus:ring-luxury-ink/5 transition-all placeholder:text-luxury-ink/20 placeholder:font-normal focus:placeholder:opacity-0 placeholder:transition-opacity shadow-sm"
              />
            </div>
          </div>

          {/* Island/Atoll Combo-box */}
          <div className="relative group">
            <label className="absolute left-6 -top-2.5 px-2 bg-luxury-bg text-[10px] font-bold uppercase tracking-[0.2em] text-luxury-ink/40 transition-all group-focus-within:text-luxury-ink z-20">
              Island / Atoll
            </label>
            <Combobox value={formData.island} onChange={handleIslandChange}>
              <div className="relative">
                <div className="relative w-full cursor-default overflow-hidden rounded-2xl bg-white text-left focus:outline-none shadow-sm">
                  <MapPin className="absolute left-6 top-1/2 -translate-y-1/2 text-luxury-ink/20 z-10" size={18} strokeWidth={1.2} />
                  <ComboboxInput
                    className="w-full pl-14 pr-12 py-5 rounded-2xl border border-luxury-ink/5 text-[13px] font-bold text-luxury-ink focus:outline-none focus:border-luxury-ink/20 focus:ring-1 focus:ring-luxury-ink/5 transition-all placeholder:text-luxury-ink/20 placeholder:font-normal focus:placeholder:opacity-0 placeholder:transition-opacity"
                    displayValue={(island: string) => island}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search for your Island or Atoll..."
                  />
                  <ComboboxButton className="absolute inset-y-0 right-0 flex items-center pr-4">
                    <ChevronDown className="h-5 w-5 text-luxury-ink/20" aria-hidden="true" />
                  </ComboboxButton>
                </div>
                <Transition
                  as={Fragment}
                  leave="transition ease-in duration-100"
                  leaveFrom="opacity-100"
                  leaveTo="opacity-0"
                  afterLeave={() => setQuery('')}
                >
                  <ComboboxOptions className="absolute mt-3 max-h-60 w-full overflow-auto rounded-[1.5rem] bg-white py-2 text-base shadow-2xl ring-1 ring-luxury-ink/5 focus:outline-none sm:text-sm z-50">
                    {filteredIslands.length === 0 && query !== '' ? (
                      <div className="relative cursor-default select-none px-6 py-4 text-luxury-ink/40 text-[11px] font-bold uppercase tracking-[0.2em]">
                        Nothing found.
                      </div>
                    ) : (
                      filteredIslands.map((island) => (
                        <ComboboxOption
                          key={island}
                          className={({ focus }) =>
                            `relative cursor-default select-none py-4 pl-12 pr-6 transition-colors ${
                              focus ? 'bg-luxury-sand/5 text-luxury-ink' : 'text-luxury-ink/60'
                            }`
                          }
                          value={island}
                        >
                          {({ selected }) => (
                            <>
                              <span className={`block truncate text-[13px] ${selected ? 'font-bold text-luxury-ink' : 'font-medium'}`}>
                                {island}
                              </span>
                              {selected ? (
                                <span className={`absolute inset-y-0 left-0 flex items-center pl-4 text-luxury-gold`}>
                                  <Check className="h-4 w-4" aria-hidden="true" />
                                </span>
                              ) : null}
                            </>
                          )}
                        </ComboboxOption>
                      ))
                    )}
                  </ComboboxOptions>
                </Transition>
              </div>
            </Combobox>
          </div>

          {/* Boat Name */}
          <div className="relative group">
            <label className="absolute left-6 -top-2.5 px-2 bg-luxury-bg text-[10px] font-bold uppercase tracking-[0.2em] text-luxury-ink/40 transition-all group-focus-within:text-luxury-ink z-10">
              Boat Name (Optional)
            </label>
            <div className="relative">
              <Ship className="absolute left-6 top-1/2 -translate-y-1/2 text-luxury-ink/20" size={18} strokeWidth={1.2} />
              <input
                type="text"
                name="boatName"
                value={formData.boatName}
                onChange={handleChange}
                placeholder="e.g., SeaSpeed or MV Princess"
                className="w-full pl-14 pr-6 py-5 rounded-2xl border border-luxury-ink/5 bg-white text-[13px] font-bold text-luxury-ink focus:outline-none focus:border-luxury-ink/20 focus:ring-1 focus:ring-luxury-ink/5 transition-all placeholder:text-luxury-ink/20 placeholder:font-normal focus:placeholder:opacity-0 placeholder:transition-opacity shadow-sm"
              />
            </div>
          </div>
        </div>
      </section>

      {/* Additional Notes Section */}
      <section className="space-y-10">
        <div className="flex items-center space-x-4 border-b border-luxury-ink/5 pb-6">
          <div className="p-3 bg-luxury-sand/10 rounded-xl">
            <MessageSquare size={20} className="text-luxury-ink" strokeWidth={1.2} />
          </div>
          <h3 className="text-[11px] font-bold uppercase tracking-[0.3em] text-luxury-ink">Additional Notes</h3>
        </div>

        <div className="relative group">
          <label className="absolute left-6 -top-2.5 px-2 bg-luxury-bg text-[10px] font-bold uppercase tracking-[0.2em] text-luxury-ink/40 transition-all group-focus-within:text-luxury-ink z-10">
            Message (Optional)
          </label>
          <div className="relative">
            <MessageSquare className="absolute left-6 top-7 text-luxury-ink/20" size={18} strokeWidth={1.2} />
            <textarea
              name="message"
              value={formData.message}
              onChange={handleChange}
              rows={4}
              placeholder="e.g., Please deliver after 4 PM or leave at the security desk."
              className="w-full pl-14 pr-6 py-6 rounded-2xl border border-luxury-ink/5 bg-white text-[13px] font-bold text-luxury-ink focus:outline-none focus:border-luxury-ink/20 focus:ring-1 focus:ring-luxury-ink/5 transition-all placeholder:text-luxury-ink/20 placeholder:font-normal focus:placeholder:opacity-0 placeholder:transition-opacity resize-none shadow-sm"
            />
          </div>
        </div>
      </section>
    </div>
  );
}
